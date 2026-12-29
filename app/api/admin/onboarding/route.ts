import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import crypto from 'crypto';
import { supabaseAdminEngine } from '@/lib/supabase-server';
import { apiError } from '@/lib/api-response';
import { assertOwnerCanWrite } from '@/lib/subscription';
import { isTenantLoginBlocked } from '@/lib/tenant-access';
import {
  DEFAULT_TEMPLATE_ITEMS, MAX_TITLE, cleanText, ownerOwnsTenant, recordHistory,
} from '@/lib/onboarding-checklist';

// =====================================================================================
// TENANT ONBOARDING CHECKLIST — list & creation.
//
// GET  ?tenant_id=..   owner: items + history for their own tenant, plus their templates;
//                      tenant: strictly their own items + history, no templates.
// POST { tenant_id, template_id? | items?: string[], save_as_template?: string }
//                      owner only: create a checklist from a reusable template, the built-in
//                      defaults (when blank), or a custom list of item titles. Optionally saves
//                      that exact item list as a named reusable template for future tenants.
// =====================================================================================

export async function GET(request: NextRequest) {
  try {
    const ownerId = request.headers.get('x-rentmaster-uid');
    const tenantHeaderId = request.headers.get('x-rentmaster-tenant-id');
    if (!ownerId && !tenantHeaderId) {
      return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
    }

    const requestedTenant = (request.nextUrl.searchParams.get('tenant_id') || '').trim();
    const tenantId = tenantHeaderId || requestedTenant;
    if (!tenantId) {
      return NextResponse.json({ error: 'A tenant is required.' }, { status: 400 });
    }
    if (tenantHeaderId && requestedTenant && requestedTenant !== tenantHeaderId) {
      return NextResponse.json({ error: 'You may only view your own onboarding checklist.' }, { status: 403 });
    }
    if (!tenantHeaderId) {
      const guard = await assertOwnerCanWrite(request.headers.get('x-rentmaster-role'), ownerId);
      if (!guard.ok) return NextResponse.json(guard.body, { status: guard.status });
      if (!(await ownerOwnsTenant(ownerId!, tenantId))) {
        return NextResponse.json({ error: 'Tenant not found.' }, { status: 404 });
      }
    } else {
      const { data: own } = await supabaseAdminEngine
        .from('tenants').select('property_id, allow_login_unassigned')
        .eq('id', tenantHeaderId).maybeSingle();
      if (!own || isTenantLoginBlocked(own)) {
        return NextResponse.json({ error: 'Your account is not linked to a property right now. Please contact your landlord.' }, { status: 403 });
      }
    }

    const [itemsRes, historyRes, templatesRes] = await Promise.all([
      supabaseAdminEngine.from('onboarding_items').select('*')
        .eq('tenant_id', tenantId).order('created_at', { ascending: true }),
      supabaseAdminEngine.from('onboarding_item_history').select('*')
        .eq('tenant_id', tenantId).order('created_at', { ascending: true }),
      tenantHeaderId
        ? Promise.resolve({ data: [], error: null })
        : supabaseAdminEngine.from('onboarding_templates').select('*')
            .eq('owner_id', ownerId!).order('created_at', { ascending: false }),
    ]);
    const err = [itemsRes, historyRes, templatesRes].find((r) => r.error)?.error;
    // Before ADD_ONBOARDING_CHECKLIST.sql runs, degrade to empty lists rather than 500.
    if (err && (err.code === 'PGRST205' || err.code === '42P01')) {
      return NextResponse.json({ success: true, provisioned: false, items: [], history: [], templates: [] });
    }
    if (err) return apiError(request, err);

    return NextResponse.json({
      success: true,
      provisioned: true,
      items: itemsRes.data || [],
      history: historyRes.data || [],
      templates: templatesRes.data || [],
      defaults: tenantHeaderId ? undefined : DEFAULT_TEMPLATE_ITEMS,
    }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}

export async function POST(request: NextRequest) {
  try {
    const ownerId = request.headers.get('x-rentmaster-uid');
    if (!ownerId || request.headers.get('x-rentmaster-tenant-id')) {
      return NextResponse.json({ error: 'Only the owner can create a checklist.' }, { status: 403 });
    }
    const guard = await assertOwnerCanWrite(request.headers.get('x-rentmaster-role'), ownerId);
    if (!guard.ok) return NextResponse.json(guard.body, { status: guard.status });

    const body = await request.json();
    const tenantId = cleanText(body?.tenant_id, 64);
    if (!tenantId || !(await ownerOwnsTenant(ownerId, tenantId))) {
      return NextResponse.json({ error: 'Tenant not found.' }, { status: 404 });
    }

    // Choose the item list: explicit custom items, a chosen template, or (when blank) the built-in
    // defaults. An empty custom field means "use the defaults", not "error".
    let titles: string[] = DEFAULT_TEMPLATE_ITEMS;
    if (Array.isArray(body?.items) && body.items.length) {
      titles = body.items.map((x: unknown) => cleanText(x, MAX_TITLE)).filter(Boolean);
      if (!titles.length) titles = DEFAULT_TEMPLATE_ITEMS;
    } else if (body?.template_id) {
      const { data: tpl } = await supabaseAdminEngine.from('onboarding_templates')
        .select('items').eq('id', String(body.template_id)).eq('owner_id', ownerId).maybeSingle();
      if (!tpl) return NextResponse.json({ error: 'Template not found.' }, { status: 404 });
      titles = (tpl.items || []).map((x: string) => cleanText(x, MAX_TITLE)).filter(Boolean);
    }
    titles = Array.from(new Set(titles)).slice(0, 50);
    if (!titles.length) {
      return NextResponse.json({ error: 'Add at least one checklist item.' }, { status: 400 });
    }

    // Optionally save the same item list as a named reusable template.
    const templateName = cleanText(body?.save_as_template, 120);
    if (templateName) {
      const { error: tplErr } = await supabaseAdminEngine.from('onboarding_templates').insert([{
        id: crypto.randomUUID(), owner_id: ownerId, name: templateName, items: titles,
      }]);
      if (tplErr) return apiError(request, tplErr);
    }

    // Idempotent: don't duplicate items that already exist for this tenant (e.g. a second click).
    const { data: existing } = await supabaseAdminEngine.from('onboarding_items')
      .select('title').eq('tenant_id', tenantId);
    const have = new Set((existing || []).map((r: any) => String(r.title).toLowerCase()));
    const fresh = titles.filter((title) => !have.has(title.toLowerCase()));

    const requestedType = ['photo', 'hard_copy', 'both'].includes(body?.request_type)
      ? body.request_type
      : 'photo';
    const rows = fresh.map((title) => ({
      id: crypto.randomUUID(), owner_id: ownerId, tenant_id: tenantId, title,
      status: 'pending', version: 1,
      request_type: requestedType,
      submission_type: requestedType === 'hard_copy' ? 'physical_handover' : 'file',
    }));
    if (rows.length) {
      const { error } = await supabaseAdminEngine.from('onboarding_items').insert(rows);
      if (error) {
        if (error.code === 'PGRST204' || error.code === '42703') {
          return NextResponse.json({
            success: false,
            error: 'Onboarding checklists need ADD_ONBOARDING_CHECKLIST.sql and ADD_ONBOARDING_REQUEST_TYPES.sql to be run first.',
          }, { status: 409 });
        }
        return apiError(request, error);
      }
      for (const row of rows) {
        await recordHistory({
          itemId: row.id, tenantId, actorId: ownerId, actorRole: request.headers.get('x-rentmaster-role') || 'owner',
          action: 'created', version: 1,
        });
      }
    }
    return NextResponse.json({ success: true, created: rows.length }, { status: 201 });
  } catch (err) {
    return apiError(request, err);
  }
}
