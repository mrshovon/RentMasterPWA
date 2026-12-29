import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { supabaseAdminEngine } from '@/lib/supabase-server';
import { apiError } from '@/lib/api-response';

// =====================================================================================
// ONBOARDING PENDING COUNT — lightweight badge + banner signal for BOTH dashboards.
//
// Tenant: counts their own items needing attention (pending / submitted / rerequested).
// Owner:  counts pending / submitted / rerequested items across THEIR tenants, plus how many
//         delete requests are waiting for super-admin approval.
// Strictly scoped by x-rentmaster-tenant-id or x-rentmaster-uid; degrades to 0 before the
// onboarding tables exist so the dashboards never break.
// =====================================================================================

export async function GET(request: NextRequest) {
  try {
    const ownerId = request.headers.get('x-rentmaster-uid');
    const tenantId = request.headers.get('x-rentmaster-tenant-id');
    if (!ownerId && !tenantId) {
      return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
    }

    let query = tenantId
      ? supabaseAdminEngine.from('onboarding_items')
          .select('id, status, delete_requested, deleted')
          .eq('tenant_id', tenantId)
          .in('status', ['pending', 'submitted', 'rerequested'])
      : supabaseAdminEngine.from('onboarding_items')
          .select('id, status, delete_requested, deleted')
          .eq('owner_id', ownerId!)
          .in('status', ['pending', 'submitted', 'rerequested']);

    const { data, error } = await query;
    if (error) {
      if (error.code === 'PGRST205' || error.code === '42P01' || error.code === '42703') {
        return NextResponse.json({ success: true, provisioned: false, pendingCount: 0, deleteRequests: 0 });
      }
      return apiError(request, error);
    }

    const items = data || [];
    let deleteRequests = 0;
    if (!tenantId) {
      const { data: delRows, error: delErr } = await supabaseAdminEngine
        .from('onboarding_items')
        .select('id')
        .eq('owner_id', ownerId!)
        .eq('delete_requested', true)
        .eq('deleted', false);
      if (!delErr) deleteRequests = (delRows || []).length;
    }

    return NextResponse.json({
      success: true,
      provisioned: true,
      pendingCount: items.length,
      deleteRequests,
    }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}
