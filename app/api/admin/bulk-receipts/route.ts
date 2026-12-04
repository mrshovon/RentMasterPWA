import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { supabaseAdminEngine } from '@/lib/supabase-server';
import { apiError } from '@/lib/api-response';

// =====================================================================================
// BULK RENT RECEIPTS — one payload, two audiences.
//
// GET ?year=2026&from_month=1&to_month=12&mode=blank|recorded&month_scope=all|paid_partial
//     [&property_id=..][&tenant_id=..]
//
// Landlord (x-rentmaster-uid): may pre-print a blank receipt book or reprint recorded receipts for
//   their own active tenants (property_id IS NOT NULL), optionally filtered by unit/tenant.
// Tenant (x-rentmaster-tenant-id): STRICTLY their own tenancy, recorded mode only. A tenant cannot
//   ask for blank books or name another tenant — the id comes from the verified header, not the URL.
//
// THREE batched queries: tenants (+ property join), ledgers in the month range, installments for
// those ledgers. Grouping after that is in memory — no N+1, regardless of tenant/month count.
//
// Field map: tenants.monthly_rent is the agreed rent used on blank books; billing_ledgers is the
// billed month; billing_payments holds one row per installment (paid_on/amount/method/note).
// The only signature is the OWNER's user_metadata.signature_url — the same source single receipts
// use. Tenants have no stored signature; their line stays blank on the printed counterfoil.
// =====================================================================================

const pad = (n: number) => String(n).padStart(2, '0');
const monthKey = (year: number, month: number) => `${year}-${pad(month)}`;

function whole(v: unknown): number {
  const n = Number(v || 0);
  return Number.isFinite(n) ? n : 0;
}

export async function GET(request: NextRequest) {
  try {
    const ownerId = request.headers.get('x-rentmaster-uid');
    const tenantId = request.headers.get('x-rentmaster-tenant-id');
    if (!ownerId && !tenantId) {
      return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
    }

    const params = request.nextUrl.searchParams;
    const year = Number.parseInt(params.get('year') || '', 10);
    const fromMonth = Number.parseInt(params.get('from_month') || '', 10);
    const toMonth = Number.parseInt(params.get('to_month') || '', 10);
    const propertyId = (params.get('property_id') || '').trim();
    const requestedTenant = (params.get('tenant_id') || '').trim();
    const scope = params.get('month_scope') === 'paid_partial' ? 'paid_partial' : 'all';

    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return NextResponse.json({ error: 'A valid year is required.' }, { status: 400 });
    }
    if (!Number.isInteger(fromMonth) || !Number.isInteger(toMonth) ||
        fromMonth < 1 || fromMonth > 12 || toMonth < 1 || toMonth > 12 || fromMonth > toMonth) {
      return NextResponse.json({ error: 'Months must be 1–12, with start before end.' }, { status: 400 });
    }

    // A tenant token overrides every audience filter and forbids blank books.
    const tenantOnly = !!tenantId;
    const mode = tenantOnly ? 'recorded' : (params.get('mode') === 'blank' ? 'blank' : 'recorded');

    let tenantQuery = supabaseAdminEngine
      .from('tenants')
      .select(`
        id, owner_id, name, phone, property_id, monthly_rent, rented_date, advance_amount,
        properties:property_id ( id, name, flat_no, address, receipt_name, owner_phone )
      `)
      .not('property_id', 'is', null);
    if (tenantOnly) {
      tenantQuery = tenantQuery.eq('id', tenantId!);
    } else {
      tenantQuery = tenantQuery.eq('owner_id', ownerId!);
      if (propertyId) tenantQuery = tenantQuery.eq('property_id', propertyId);
      if (requestedTenant) tenantQuery = tenantQuery.eq('id', requestedTenant);
    }

    const { data: tenantRows, error: tenantError } = await tenantQuery;
    if (tenantError) return apiError(request, tenantError);
    const tenants = tenantRows || [];
    const tenantIds = tenants.map((t: any) => String(t.id));
    if (!tenantIds.length) {
      return NextResponse.json({
        success: true,
        filters: { year, fromMonth, toMonth, mode, scope },
        owner: { signatureUrl: null },
        receipts: [],
      }, { status: 200 });
    }

    const fromKey = monthKey(year, fromMonth);
    const toKey = monthKey(year, toMonth);

    // Ledgers + installments, batched.
    const { data: ledgerRows, error: ledgerError } = await supabaseAdminEngine
      .from('billing_ledgers')
      .select('id, tenant_id, billing_month, rent_amount, total_payable, amount_paid, payment_status')
      .in('tenant_id', tenantIds)
      .gte('billing_month', fromKey)
      .lte('billing_month', toKey);
    if (ledgerError) return apiError(request, ledgerError);
    const ledgers = ledgerRows || [];
    const ledgerByKey = new Map<string, any>();
    for (const l of ledgers) ledgerByKey.set(`${l.tenant_id}:${l.billing_month}`, l);

    const ledgerIds = ledgers.map((l: any) => String(l.id));
    const paymentsByLedger = new Map<string, any[]>();
    if (ledgerIds.length) {
      const { data: paymentRows, error: paymentError } = await supabaseAdminEngine
        .from('billing_payments')
        .select('id, ledger_id, amount, paid_on, method, note')
        .in('ledger_id', ledgerIds)
        .order('paid_on', { ascending: true });
      if (paymentError) return apiError(request, paymentError);
      for (const p of paymentRows || []) {
        const list = paymentsByLedger.get(String(p.ledger_id)) || [];
        list.push(p);
        paymentsByLedger.set(String(p.ledger_id), list);
      }
    }

    // The signature is the OWNER's, from the same metadata source as every existing receipt.
    const ownerIds = Array.from(new Set(tenants.map((t: any) => String(t.owner_id)).filter(Boolean)));
    let signatureUrl: string | null = null;
    if (ownerIds.length) {
      const { data: ownerAuth } = await supabaseAdminEngine.auth.admin.getUserById(ownerIds[0]);
      signatureUrl = ((ownerAuth?.user?.user_metadata as any) || {}).signature_url || null;
    }

    const receipts: any[] = [];
    for (const t of tenants as any[]) {
      for (let m = fromMonth; m <= toMonth; m++) {
        const key = monthKey(year, m);
        const ledger = ledgerByKey.get(`${t.id}:${key}`);
        const installments = ledger ? (paymentsByLedger.get(String(ledger.id)) || []) : [];
        const billed = mode === 'blank' ? whole(t.monthly_rent) : (ledger ? whole(ledger.total_payable) : 0);
        const paid = mode === 'blank' || !ledger ? null : whole(ledger.amount_paid);
        const due = mode === 'blank' || !ledger ? null : Math.max(0, billed - whole(paid));
        const status = mode === 'blank' || !ledger
          ? null
          : (whole(paid) >= billed ? 'Paid' : (whole(paid) > 0 ? 'Partial' : 'Unpaid'));

        // "Paid/Partial only" means months with a recorded payment, not merely an invoice.
        if (mode === 'recorded' && scope === 'paid_partial' && !installments.length) continue;

        receipts.push({
          receiptNo: `RCP-${key.replace('-', '')}-${String(t.id).replace(/-/g, '').slice(0, 6).toUpperCase()}`,
          monthKey: key,
          mode,
          tenant: { id: String(t.id), name: t.name || null, phone: t.phone || null },
          property: {
            id: String(t.property_id),
            name: t.properties?.name || null,
            flatNo: t.properties?.flat_no || null,
            address: t.properties?.address || null,
            receiptName: t.properties?.receipt_name || null,
            ownerPhone: t.properties?.owner_phone || null,
          },
          rent: whole(t.monthly_rent),
          billed,
          paid,
          due,
          status,
          installments: mode === 'recorded'
            ? installments.map((p: any) => ({
                date: String(p.paid_on),
                amount: whole(p.amount),
                method: String(p.method || 'cash'),
                note: p.note ?? null,
              }))
            : [],
        });
      }
    }

    return NextResponse.json({
      success: true,
      filters: { year, fromMonth, toMonth, mode, scope, propertyId, tenantId },
      owner: { signatureUrl },
      receipts,
    }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}
