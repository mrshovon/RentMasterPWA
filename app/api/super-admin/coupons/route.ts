import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { supabaseAdminEngine } from '@/lib/supabase-server';
import { apiError } from '@/lib/api-response';
import {
  listCoupons, normaliseCouponCode, isCouponSchemaError, COUPON_SCHEMA_MESSAGE,
  type CouponVisibility, type DiscountType, type UsageMode,
} from '@/lib/coupons';

// =====================================================================================
// 🎟️ COUPONS — SUPER ADMIN
// GET -> all codes with redemption counts. POST -> create a coupon.
// Admin-only via the /api/super-admin/* gate in middleware.ts.
// =====================================================================================

export function parseCouponBody(body: any):
  | { ok: true; data: { code: string; discount_type: DiscountType; discount_value: number; usage_mode: UsageMode; visibility: CouponVisibility; target_owner_id: string | null; active: boolean; expires_at: string | null } }
  | { ok: false; error: string } {
  const code = normaliseCouponCode(body?.code);
  if (!code) return { ok: false, error: 'Use 2–40 letters, digits, dashes or underscores for the code.' };

  const discountType = body?.discount_type;
  if (discountType !== 'percent' && discountType !== 'amount') {
    return { ok: false, error: 'Choose percentage or fixed amount.' };
  }
  const value = Number(body?.discount_value);
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, error: 'The discount value must be greater than zero.' };
  }
  if (discountType === 'percent' && value > 100) {
    return { ok: false, error: 'A percentage discount cannot exceed 100%.' };
  }
  if (discountType === 'amount' && value > 1_000_000) {
    return { ok: false, error: 'That fixed discount is too large.' };
  }
  const usageMode = body?.usage_mode === undefined ? 'multi' : body.usage_mode;
  if (usageMode !== 'multi' && usageMode !== 'single_per_user') {
    return { ok: false, error: 'Choose multi-use or once per user.' };
  }
  const visibility: CouponVisibility = body?.visibility === undefined ? 'public' : body.visibility;
  if (visibility !== 'public' && visibility !== 'specific_user' && visibility !== 'hidden') {
    return { ok: false, error: 'Choose public, specific owner, or code only.' };
  }
  let targetOwnerId: string | null = null;
  if (visibility === 'specific_user') {
    targetOwnerId = String(body?.target_owner_id ?? '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetOwnerId)) {
      return { ok: false, error: 'Choose the owner who may use this coupon.' };
    }
  }
  let expiresAt: string | null = null;
  if (body?.expires_at) {
    const d = new Date(body.expires_at);
    if (Number.isNaN(d.getTime())) return { ok: false, error: 'Enter a valid expiry date.' };
    expiresAt = d.toISOString();
  }
  return {
    ok: true,
    data: {
      code,
      discount_type: discountType,
      discount_value: Math.round(value * 100) / 100,
      usage_mode: usageMode,
      visibility,
      target_owner_id: targetOwnerId,
      active: body?.active !== false,
      expires_at: expiresAt,
    },
  };
}

export async function GET(request: Request) {
  try {
    const items = await listCoupons();
    return NextResponse.json({ success: true, count: items.length, data: items }, { status: 200 });
  } catch (err: any) {
    if (isCouponSchemaError(err)) {
      return NextResponse.json({ success: false, error: COUPON_SCHEMA_MESSAGE }, { status: 409 });
    }
    return apiError(request, err);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const parsed = parseCouponBody(await request.json());
    if ('error' in parsed) return NextResponse.json({ success: false, error: parsed.error }, { status: 400 });

    const { data, error } = await supabaseAdminEngine
      .from('subscription_coupons')
      .insert([{ id: crypto.randomUUID(), ...parsed.data }])
      .select('*')
      .single();
    if (error?.code === '23505') {
      return NextResponse.json({ success: false, error: 'A coupon with that code already exists.' }, { status: 409 });
    }
    if (isCouponSchemaError(error)) {
      return NextResponse.json({ success: false, error: COUPON_SCHEMA_MESSAGE }, { status: 409 });
    }
    if (error) return apiError(request, error);
    return NextResponse.json({ success: true, data: { ...data, uses: 0 } }, { status: 201 });
  } catch (err) {
    return apiError(request, err);
  }
}

// POST kept as an alias for callers that use POST to create.
export const POST = PUT;
