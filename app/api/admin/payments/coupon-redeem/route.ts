import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { activateSubscription } from '@/lib/payments/activate';
import { checkTierPurchasable, findPendingSubmission } from '@/lib/payments/eligibility';
import { recordCouponRedemption, validateCoupon } from '@/lib/coupons';
import { sendPushToUsers } from '@/lib/push-send';
import { apiError } from '@/lib/api-response';

// =====================================================================================
// 🎟️ INSTANT COUPON REDEMPTION — OWNER SIDE
// POST { code, tierId } when a valid coupon covers 100% of the price. Activates the plan
// directly with amountPaid: 0 — no gateway charge or manual bKash submission — and writes
// the redemption atomically so a single-per-user code cannot be redeemed twice.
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
    if (!quote.free) {
      return NextResponse.json({
        success: false,
        error: 'This coupon does not cover the full price. Choose a payment method instead.',
      }, { status: 400 });
    }
    if (await findPendingSubmission(uid)) {
      return NextResponse.json({
        success: false,
        code: 'ALREADY_PENDING',
        error: 'You already have a payment in progress. Finish or cancel it first.',
      }, { status: 409 });
    }

    const tier = await activateSubscription({
      ownerId: uid,
      tierId: check.tier.id,
      amountPaid: 0,
      ref: `COUPON:${quote.coupon.code}`,
    });

    const redemption = await recordCouponRedemption({
      couponId: quote.coupon.id,
      ownerId: uid,
      submissionId: null,
      discountAmount: quote.discount,
      singleUse: quote.coupon.usage_mode === 'single_per_user',
    });
    if ('alreadyUsed' in redemption) {
      // The plan is already active; a concurrent redemption must not turn this into a 500.
      if (redemption.error && !redemption.alreadyUsed) return apiError(request, redemption.error);
    }

    const tierName = tier?.name || check.tier.name || check.tier.id;
    try {
      await sendPushToUsers([uid], {
        title: 'Coupon applied',
        body: `Your ${tierName} plan is now active.`,
        url: '/owner#plan',
        tag: `coupon-${quote.coupon.id}`,
      });
    } catch (pushErr) {
      console.error('[coupon-redeem] push dispatch failed (non-fatal):', pushErr);
    }
    return NextResponse.json({
      success: true,
      data: { tierId: check.tier.id, tierName, code: quote.coupon.code, discount: quote.discount },
    }, { status: 200 });
  } catch (err) {
    return apiError(request, err);
  }
}
