import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { supabaseAdminEngine } from '@/lib/supabase-server';
import { apiError } from '@/lib/api-response';
import { parseCouponBody } from '../route';
import { isCouponSchemaError, COUPON_SCHEMA_MESSAGE } from '@/lib/coupons';

// =====================================================================================
// 🎟️ COUPON — SUPER ADMIN single row
// PATCH -> edit code / discount / usage / active / expiry.
// DELETE -> only when never redeemed (the FK restrict on coupon_redemptions is the backstop);
//          deactivate instead to retire a used code without losing history.
// =====================================================================================

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await request.json();
    // Allow an active-only toggle without resending every other field.
    const patch: Record<string, any> = {};
    if (typeof body?.active === 'boolean') patch.active = body.active;
    if (body?.code !== undefined || body?.discount_type !== undefined || body?.discount_value !== undefined
      || body?.usage_mode !== undefined || body?.visibility !== undefined
      || body?.target_owner_id !== undefined || body?.expires_at !== undefined) {
      const merged = {
        code: body?.code,
        discount_type: body?.discount_type,
        discount_value: body?.discount_value,
        usage_mode: body?.usage_mode,
        visibility: body?.visibility,
        target_owner_id: body?.target_owner_id,
        expires_at: body?.expires_at,
        active: body?.active,
      };
      // Fill in the existing row for fields omitted from a partial PATCH.
      const { data: existing } = await supabaseAdminEngine
        .from('subscription_coupons')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (!existing) return NextResponse.json({ success: false, error: 'Coupon not found.' }, { status: 404 });
      const parsed = parseCouponBody({
        code: merged.code ?? existing.code,
        discount_type: merged.discount_type ?? existing.discount_type,
        discount_value: merged.discount_value ?? existing.discount_value,
        usage_mode: merged.usage_mode ?? existing.usage_mode,
        visibility: merged.visibility ?? existing.visibility,
        target_owner_id: merged.target_owner_id === undefined ? existing.target_owner_id : merged.target_owner_id,
        expires_at: merged.expires_at === undefined ? existing.expires_at : merged.expires_at,
        active: merged.active ?? existing.active,
      });
      if ('error' in parsed) return NextResponse.json({ success: false, error: parsed.error }, { status: 400 });
      Object.assign(patch, parsed.data);
    }
    if (!Object.keys(patch).length) {
      return NextResponse.json({ success: false, error: 'Nothing to update.' }, { status: 400 });
    }
    patch.updated_at = new Date().toISOString();

    const { data, error } = await supabaseAdminEngine
      .from('subscription_coupons')
      .update(patch)
      .eq('id', id)
      .select('*')
      .single();
    if (error?.code === '23505') {
      return NextResponse.json({ success: false, error: 'A coupon with that code already exists.' }, { status: 409 });
    }
    if (isCouponSchemaError(error)) {
      return NextResponse.json({ success: false, error: COUPON_SCHEMA_MESSAGE }, { status: 409 });
    }
    if (error) return apiError(request, error);
    return NextResponse.json({ success: true, data }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { count, error: countErr } = await supabaseAdminEngine
      .from('coupon_redemptions')
      .select('id', { count: 'exact', head: true })
      .eq('coupon_id', id);
    if (isCouponSchemaError(countErr)) {
      return NextResponse.json({ success: false, error: COUPON_SCHEMA_MESSAGE }, { status: 409 });
    }
    if (countErr) return apiError(request, countErr);
    if (count && count > 0) {
      return NextResponse.json({
        success: false,
        error: 'This coupon has already been used. Switch it off instead to retire it.',
      }, { status: 409 });
    }
    const { error } = await supabaseAdminEngine
      .from('subscription_coupons')
      .delete()
      .eq('id', id);
    if (error?.code === '23503') {
      return NextResponse.json({
        success: false,
        error: 'This coupon has already been used. Switch it off instead to retire it.',
      }, { status: 409 });
    }
    if (error) return apiError(request, error);
    return NextResponse.json({ success: true }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}
