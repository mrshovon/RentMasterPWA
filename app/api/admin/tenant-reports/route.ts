import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { supabaseAdminEngine } from '@/lib/supabase-server';
import { apiError } from '@/lib/api-response';
import { shapeTenantForOwner } from '@/lib/tenants';

// =====================================================================================
// ACTIVE TENANT REPORTS — shared query for the Summary and Details screens.
//
// GET ?kind=summary|details&year=2026&from_month=1&to_month=12[&property_id=..][&tenant_id=..]
//
// "Active" means ASSIGNED: tenants.property_id IS NOT NULL. There is no is_active column; the
// app's own Billing tab uses the same test for whether a tenant can be billed.
//
// Field map (base schema, built by hand — do not cast ids to uuid):
//   tenants.rented_date      -> move-in / lease start
//   tenants.monthly_rent     -> agreed rent (header, and the fallback for a month not yet billed)
//   tenants.advance_amount   -> deposit held (no advance ledger exists)
//   billing_ledgers.billing_month -> text "YYYY-MM"
//   billing_ledgers.total_payable -> the billed amount; payments are not split by component, so
//                                   this (not rent_amount alone) is what a payment clears.
//                                   rent/service/extra/discount are also returned for DETAILS.
//   billing_payments         -> one row per INSTALLMENT, paid_on is a date, method/note optional
//
// THREE queries total, regardless of tenant or month count: tenants (+ property join), ledgers in
// the month range, payments for those ledgers. Everything after that is grouping in memory — no
// per-tenant or per-month database calls.
// =====================================================================================

const pad = (n: number) => String(n).padStart(2, '0');
const monthKey = (year: number, month: number) => `${year}-${pad(month)}`;

type MonthStatus = 'N/A' | 'Bill not generated' | 'Upcoming' | 'Paid' | 'Partial' | 'Due';

function whole(value: unknown): number {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n : 0;
}

export async function GET(request: NextRequest) {
  try {
    const ownerId = request.headers.get('x-rentmaster-uid');
    if (!ownerId || ownerId === 'YOUR_ACTUAL_USER_UUID_FROM_DATABASE') {
      return NextResponse.json({ error: 'Context matching identity extraction missing.' }, { status: 400 });
    }

    const params = request.nextUrl.searchParams;
    const kind = params.get('kind') === 'details' ? 'details' : 'summary';
    const year = Number.parseInt(params.get('year') || '', 10);
    const fromMonth = Number.parseInt(params.get('from_month') || '', 10);
    const toMonth = Number.parseInt(params.get('to_month') || '', 10);
    const propertyId = (params.get('property_id') || '').trim();
    const tenantId = (params.get('tenant_id') || '').trim();

    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return NextResponse.json({ error: 'A valid year is required (e.g. 2026).' }, { status: 400 });
    }
    if (!Number.isInteger(fromMonth) || !Number.isInteger(toMonth) ||
        fromMonth < 1 || fromMonth > 12 || toMonth < 1 || toMonth > 12) {
      return NextResponse.json({ error: 'Months must be between 1 and 12.' }, { status: 400 });
    }
    if (fromMonth > toMonth) {
      return NextResponse.json({ error: 'The start month must be before the end month.' }, { status: 400 });
    }

    const fromKey = monthKey(year, fromMonth);
    const toKey = monthKey(year, toMonth);
    const now = new Date();
    const currentKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;

    // 1. Tenants — assigned only, scoped to the caller, with the property/unit in the same query.
    let tenantQuery = supabaseAdminEngine
      .from('tenants')
      .select(`
        id, name, phone, property_id, monthly_rent, due_date, rented_date, service_charge,
        advance_amount, nid_encrypted, created_at,
        properties:property_id ( id, name, flat_no, address )
      `)
      .eq('owner_id', ownerId)
      .not('property_id', 'is', null);
    if (propertyId) tenantQuery = tenantQuery.eq('property_id', propertyId);
    if (tenantId) tenantQuery = tenantQuery.eq('id', tenantId);

    const { data: tenantRows, error: tenantError } = await tenantQuery;
    if (tenantError) return apiError(request, tenantError);
    const tenants = (tenantRows || []).map(shapeTenantForOwner);
    const tenantIds = tenants.map((t: any) => String(t.id));
    if (!tenantIds.length) {
      return NextResponse.json({
        success: true,
        filters: { kind, year, fromMonth, toMonth, propertyId, tenantId },
        tenants: [],
      }, { status: 200 });
    }

    // 2. Ledgers in the month range for those tenants only.
    const { data: ledgerRows, error: ledgerError } = await supabaseAdminEngine
      .from('billing_ledgers')
      .select('id, tenant_id, property_id, billing_month, rent_amount, service_charge, extra_charge, discount, total_payable, amount_paid, payment_status, paid_at')
      .in('tenant_id', tenantIds)
      .gte('billing_month', fromKey)
      .lte('billing_month', toKey);
    if (ledgerError) return apiError(request, ledgerError);
    const ledgers = ledgerRows || [];
    const ledgerByTenantMonth = new Map<string, any>();
    for (const l of ledgers) {
      ledgerByTenantMonth.set(`${l.tenant_id}:${l.billing_month}`, l);
    }

    // 3. Installments for those ledgers, one batched query.
    const ledgerIds = ledgers.map((l: any) => String(l.id));
    const paymentsByLedger = new Map<string, any[]>();
    if (ledgerIds.length) {
      const { data: paymentRows, error: paymentError } = await supabaseAdminEngine
        .from('billing_payments')
        .select('id, ledger_id, tenant_id, amount, paid_on, method, note, payment_no')
        .in('ledger_id', ledgerIds)
        .order('paid_on', { ascending: true });
      if (paymentError) return apiError(request, paymentError);
      for (const p of paymentRows || []) {
        const list = paymentsByLedger.get(String(p.ledger_id)) || [];
        list.push(p);
        paymentsByLedger.set(String(p.ledger_id), list);
      }
    }

    const reportTenants = tenants.map((t: any) => {
      const moveInKey = t.rented_date ? String(t.rented_date).slice(0, 7) : null;
      const months: {
        monthKey: string; billed: number; paid: number; due: number;
        status: MonthStatus; payments: any[]; installmentCount: number;
        breakdown: { rent: number; serviceCharge: number; extraCharge: number; discount: number } | null;
      }[] = [];

      for (let m = fromMonth; m <= toMonth; m++) {
        const key = monthKey(year, m);
        const ledger = ledgerByTenantMonth.get(`${t.id}:${key}`);
        const installments = ledger ? (paymentsByLedger.get(String(ledger.id)) || []) : [];
        const preMoveIn = !!moveInKey && key < moveInKey;
        const upcoming = key > currentKey && !ledger;

        let billed = ledger ? whole(ledger.total_payable) : 0;
        let paid = ledger ? whole(ledger.amount_paid) : 0;
        let due = Math.max(0, billed - paid);
        let status: MonthStatus;
        const breakdown = ledger ? {
          rent: whole(ledger.rent_amount),
          serviceCharge: whole(ledger.service_charge),
          extraCharge: whole(ledger.extra_charge),
          discount: whole(ledger.discount),
        } : null;

        if (preMoveIn) {
          billed = 0; paid = 0; due = 0;
          status = 'N/A';
        } else if (upcoming) {
          billed = 0; paid = 0; due = 0;
          status = 'Upcoming';
        } else if (!ledger) {
          // No invoice exists for a past/current month. Showing the agreed rent as a billed figure
          // would invent a bill; the honest answer is "not generated" with zeroes.
          billed = 0; paid = 0; due = 0;
          status = 'Bill not generated';
        } else if (paid >= billed) {
          status = 'Paid';
        } else if (paid > 0) {
          status = 'Partial';
        } else {
          status = 'Due';
        }

        months.push({
          monthKey: key,
          billed,
          paid,
          due,
          status,
          breakdown,
          // Always kept so the KPI is correct even in `summary` mode, where the rows themselves
          // are not sent to keep the payload small.
          installmentCount: installments.length,
          payments: kind === 'details'
            ? installments.map((p: any) => ({
                id: String(p.id),
                date: String(p.paid_on),
                amount: whole(p.amount),
                method: String(p.method || 'cash'),
                note: p.note ?? null,
              }))
            : [],
        });
      }

      const totalCollected = months.reduce((s, m) => s + m.paid, 0);
      const totalDue = months.reduce((s, m) => s + m.due, 0);
      const numberOfDues = months.filter((m) => m.status === 'Due' || m.status === 'Partial').length;
      const numberOfPartialPayments = months.filter((m) => m.installmentCount > 1).length;

      return {
        header: {
          tenantId: String(t.id),
          name: t.name || null,
          phone: t.phone || null,
          nid: t.nid ?? null,
          propertyId: String(t.property_id || ''),
          propertyName: t.properties?.name || null,
          flatNo: t.properties?.flat_no || null,
          address: t.properties?.address || null,
          moveInDate: t.rented_date || null,
          monthlyRent: whole(t.monthly_rent),
          advanceAmount: whole(t.advance_amount),
        },
        kpis: {
          totalCollected,
          totalDue,
          numberOfDues,
          numberOfPartialPayments,
          // The deposit is held, not netted off: this is the receivable for the period.
          amountToCollect: totalDue,
        },
        months,
      };
    });

    return NextResponse.json({
      success: true,
      filters: { kind, year, fromMonth, toMonth, propertyId, tenantId },
      tenants: reportTenants,
    }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}
