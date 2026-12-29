import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { supabaseAdminEngine } from '@/lib/supabase-server';
import { apiError } from '@/lib/api-response';
import { recordHistory, notifyChange } from '@/lib/onboarding-checklist';

// =====================================================================================
// SUPER ADMIN — ONBOARDING DELETE REQUESTS
//
// GET  -> pending delete requests from owners, enriched with tenant/owner names.
// POST { itemId, action: 'approve' | 'reject', reason? }
//   approve -> marks the item deleted (NOT wiped) with history intact; notifies the tenant
//              so the item remains visible as "Deleted by owner".
//   reject  -> clears delete_requested, records the refusal reason in history, notifies owner.
// Middleware 403s any non-admin caller on /api/super-admin/*.
// =====================================================================================

export async function GET(request: NextRequest) {
  try {
    const { data, error } = await supabaseAdminEngine
      .from('onboarding_items')
      .select('*')
      .eq('delete_requested', true)
      .eq('deleted', false)
      .order('delete_requested_at', { ascending: true });
    if (error) {
      if (error.code === 'PGRST205' || error.code === '42P01' || error.code === '42703') {
        return NextResponse.json({ success: true, provisioned: false, data: [] });
      }
      return apiError(request, error);
    }
    const rows = data || [];
    const tenantIds = Array.from(new Set(rows.map((r: any) => String(r.tenant_id))));
    const names = new Map<string, { name: string | null; phone: string | null; ownerName: string | null }>();
    if (tenantIds.length) {
      const { data: tRows } = await supabaseAdminEngine
        .from('tenants').select('id, name, phone').in('id', tenantIds);
      for (const t of tRows || []) {
        names.set(String(t.id), { name: t.name, phone: t.phone, ownerName: null });
      }
    }
    return NextResponse.json({
      success: true,
      provisioned: true,
      count: rows.length,
      data: rows.map((r: any) => ({
        ...r,
        tenantName: names.get(String(r.tenant_id))?.name || null,
        tenantPhone: names.get(String(r.tenant_id))?.phone || null,
      })),
    }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}

export async function POST(request: NextRequest) {
  try {
    const adminId = request.headers.get('x-rentmaster-uid');
    const body = await request.json();
    const itemId = String(body?.itemId || '');
    const action = body?.action === 'approve' ? 'approve' : body?.action === 'reject' ? 'reject' : null;
    if (!itemId || !action) {
      return NextResponse.json({ error: 'An item and an action are required.' }, { status: 400 });
    }

    const { data: item } = await supabaseAdminEngine
      .from('onboarding_items').select('*')
      .eq('id', itemId).eq('delete_requested', true).eq('deleted', false).maybeSingle();
    if (!item) {
      return NextResponse.json({ error: 'Delete request not found.' }, { status: 404 });
    }

    const now = new Date().toISOString();
    const reason = String(body?.reason || '').trim().slice(0, 1000) || null;
    if (action === 'reject' && !reason) {
      return NextResponse.json({ error: 'Give a reason for rejecting the request.' }, { status: 400 });
    }

    const patch = action === 'approve'
      ? {
          status: 'deleted', deleted: true, deleted_at: now, deleted_by: adminId,
          delete_requested: false, delete_rejection_reason: null, updated_at: now,
        }
      : {
          delete_requested: false, delete_requested_at: null, delete_requested_by: null,
          delete_rejection_reason: reason, updated_at: now,
        };

    const { data: updated, error } = await supabaseAdminEngine
      .from('onboarding_items').update(patch).eq('id', itemId).select('*').single();
    if (error) {
      if (error.code === 'PGRST204' || error.code === '42703') {
        return NextResponse.json({
          success: false,
          error: 'Delete approvals need ADD_ONBOARDING_DELETE_REQUESTS.sql to be run first.',
        }, { status: 409 });
      }
      return apiError(request, error);
    }

    await recordHistory({
      itemId, tenantId: String(item.tenant_id), actorId: adminId || 'admin', actorRole: 'admin',
      action: action === 'approve' ? 'delete_approved' : 'delete_rejected',
      version: Number(item.version), reason: reason || item.delete_reason,
    });

    if (action === 'approve') {
      notifyChange({
        to: String(item.tenant_id), audience: 'tenant',
        title: 'An onboarding item was deleted by your owner',
        body: `${item.title} was removed from your checklist.${item.delete_reason ? ` Reason: ${item.delete_reason}` : ''}`,
        tag: `onboarding-deleted-${itemId}`,
      });
    } else {
      notifyChange({
        to: String(item.owner_id), audience: 'owner',
        title: 'Delete request rejected',
        body: `${item.title} stays on the checklist. ${reason || ''}`.trim(),
        tag: `onboarding-delete-rejected-${itemId}`,
      });
    }

    return NextResponse.json({ success: true, data: updated }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}
