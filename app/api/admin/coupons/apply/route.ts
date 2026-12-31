import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { checkTierPurchasable } from '@/lib/payments/eligibility';
import { roundMoney, validateCoupon } from '@/lib/coupons';
import { apiError } from '@/lib/api-response';

// =====================================================================================
// 🎟️ COUPON QUOTE — OWNER SIDE
// POST { code, tierId } -> validate a code for this owner and return the exact breakdown
// before they choose manual bKash, online payment, or instant redemption.
// Nothing is written here; the authoritative check is repeated at payment time.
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
    const quote = await validateCoupon(body?.code, uid, Number(check.amount));
    if ('error' in quote) {
      return NextResponse.json(
        { success: false, error: quote.error, code: quote.code },
        { status: quote.status },
      );
    }
    const tierListPrice = roundMoney(Number(check.tier.price || 0));
    return NextResponse.json({
      success: true,
      data: {
        code: quote.coupon.code,
        discountType: quote.coupon.discount_type,
        usageMode: quote.coupon.usage_mode,
        tierListPrice,
        tierDiscount: roundMoney(tierListPrice - quote.listAmount),
        couponBase: quote.listAmount,
        couponCode: quote.coupon.code,
        couponDiscount: quote.discount,
        payable: quote.payable,
        free: quote.free,
      },
    }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}
