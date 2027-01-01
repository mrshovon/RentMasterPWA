import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { checkTierPurchasable } from '@/lib/payments/eligibility';
import { availableCouponsForOwner, COUPON_SCHEMA_MESSAGE, isCouponSchemaError } from '@/lib/coupons';
import { apiError } from '@/lib/api-response';

// =====================================================================================
// 🎟️ AVAILABLE COUPONS — OWNER SIDE
// POST { tierId } -> the active codes this owner may pick in the coupon modal, with the
// exact discount and payable amount for this tier. Hidden (code-only) codes are excluded;
// specific-owner codes appear only for their target owner.
// =====================================================================================

export async function POST(request: NextRequest) {
  try {
    if (request.headers.get('x-rentmaster-tenant-id')) {
      return NextResponse.json({ success: false, error: 'Tenants cannot buy plans.' }, { status: 403 });
    }
    const uid = request.headers.get('x-rentmaster-uid');
    if (!uid || uid === 'YOUR_ACTUAL_USER_UUID_FROM_DATABASE') {
      return NextResponse.json({ success: false, error: 'Context matching identity missing.' }, { status: 400 });
    }
    const body = await request.json();
    const check = await checkTierPurchasable(uid, body?.tierId);
    if (!check.ok) {
      return NextResponse.json(
        { success: false, error: check.error, ...(check.code ? { code: check.code } : {}) },
        { status: check.status },
      );
    }
    const items = await availableCouponsForOwner(uid, Number(check.amount));
    return NextResponse.json({ success: true, count: items.length, data: { items } }, { status: 200 });
  } catch (err: any) {
    if (isCouponSchemaError(err)) {
      return NextResponse.json({ success: false, error: COUPON_SCHEMA_MESSAGE }, { status: 409 });
    }
    return apiError(request, err);
  }
}
