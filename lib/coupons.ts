import { supabaseAdminEngine } from './supabase-server';

// =====================================================================================
// 🎟️ SUBSCRIPTION COUPONS — shared validation, pricing and redemption.
//
// The server is the only authority for coupon math. The owner's payment modal may display a
// quote, but checkout, manual submission and instant redemption all recompute from the stored
// coupon and the tier price, so a client can never invent a discount or use an inactive/expired
// code. Discounts stack on top of the tier's existing discount_percent (priceForOwner()).
// =====================================================================================

export type DiscountType = 'percent' | 'amount';
export type UsageMode = 'multi' | 'single_per_user';

export interface CouponRow {
  id: string;
  code: string;
  discount_type: DiscountType;
  discount_value: number;
  usage_mode: UsageMode;
  active: boolean;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CouponView extends CouponRow {
  uses: number;
}

export function normaliseCouponCode(raw: unknown): string | null {
  const code = String(raw ?? '').trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(code) ? code : null;
}

export function roundMoney(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/** True when an error means ADD_SUBSCRIPTION_COUPONS.sql has not been run yet. */
export function isCouponSchemaError(err: any): boolean {
  return ['PGRST204', 'PGRST205', '42703', '42P01'].includes(err?.code);
}

export const COUPON_SCHEMA_MESSAGE =
  'Subscription coupons are not provisioned yet — run ADD_SUBSCRIPTION_COUPONS.sql first.';

/** Admin view: every coupon plus its redemption count. */
export async function listCoupons(): Promise<CouponView[]> {
  const [{ data: coupons, error }, { data: redemptions }] = await Promise.all([
    supabaseAdminEngine.from('subscription_coupons').select('*').order('created_at', { ascending: false }),
    supabaseAdminEngine.from('coupon_redemptions').select('coupon_id'),
  ]);
  if (error) throw error;
  const counts = new Map<string, number>();
  for (const r of redemptions || []) counts.set(r.coupon_id, (counts.get(r.coupon_id) || 0) + 1);
  return (coupons || []).map((c) => ({ ...(c as CouponRow), uses: counts.get(c.id) || 0 }));
}

export interface CouponQuote {
  ok: true;
  coupon: CouponRow;
  listAmount: number;
  discount: number;
  payable: number;
  free: boolean;
}

export interface CouponRejection {
  ok: false;
  error: string;
  status: number;
  code: string;
}

/** Validate a code for one owner at a given base (already tier-discounted) amount. */
export async function validateCoupon(
  rawCode: unknown,
  ownerId: string,
  baseAmount: number,
): Promise<CouponQuote | CouponRejection> {
  const code = normaliseCouponCode(rawCode);
  if (!code) {
    return { ok: false, error: 'Enter a valid coupon code.', status: 400, code: 'COUPON_INVALID' };
  }
  const { data: coupon, error } = await supabaseAdminEngine
    .from('subscription_coupons')
    .select('*')
    .eq('code', code)
    .maybeSingle();
  if (isCouponSchemaError(error)) {
    return { ok: false, error: COUPON_SCHEMA_MESSAGE, status: 409, code: 'COUPON_NOT_PROVISIONED' };
  }
  if (error) throw error;
  if (!coupon) {
    return { ok: false, error: 'That coupon code was not found.', status: 400, code: 'COUPON_NOT_FOUND' };
  }
  const row = coupon as CouponRow;
  if (!row.active) {
    return { ok: false, error: 'That coupon is no longer active.', status: 409, code: 'COUPON_INACTIVE' };
  }
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    return { ok: false, error: 'That coupon has expired.', status: 409, code: 'COUPON_EXPIRED' };
  }
  if (row.usage_mode === 'single_per_user') {
    const { data: prior, error: priorErr } = await supabaseAdminEngine
      .from('coupon_redemptions')
      .select('id')
      .eq('coupon_id', row.id)
      .eq('owner_id', ownerId)
      .eq('single_use', true)
      .limit(1);
    if (isCouponSchemaError(priorErr)) {
      return { ok: false, error: COUPON_SCHEMA_MESSAGE, status: 409, code: 'COUPON_NOT_PROVISIONED' };
    }
    if (priorErr) throw priorErr;
    if (prior?.length) {
      return { ok: false, error: 'You have already used this coupon.', status: 409, code: 'COUPON_ALREADY_USED' };
    }
  }

  const listAmount = roundMoney(baseAmount);
  const rawDiscount = row.discount_type === 'percent'
    ? listAmount * Number(row.discount_value) / 100
    : Number(row.discount_value);
  const discount = roundMoney(Math.max(0, Math.min(listAmount, rawDiscount)));
  const payable = roundMoney(Math.max(0, listAmount - discount));
  return { ok: true, coupon: row, listAmount, discount, payable, free: payable === 0 };
}

/**
 * Record a redemption once money is confirmed (manual approval, gateway fulfilment, or a 100%
 * coupon activation). Returns false on a single-use unique violation so callers can answer 409.
 */
export async function recordCouponRedemption(args: {
  couponId: string;
  ownerId: string;
  submissionId: string | null;
  discountAmount: number;
  singleUse: boolean;
}): Promise<{ ok: true } | { ok: false; alreadyUsed: boolean; error?: any }> {
  const { error } = await supabaseAdminEngine.from('coupon_redemptions').insert([{
    id: crypto.randomUUID(),
    coupon_id: args.couponId,
    owner_id: args.ownerId,
    submission_id: args.submissionId,
    discount_amount: roundMoney(args.discountAmount),
    single_use: args.singleUse,
  }]);
  if (!error) return { ok: true };
  if (error.code === '23505') return { ok: false, alreadyUsed: true };
  if (isCouponSchemaError(error)) return { ok: false, alreadyUsed: false, error };
  return { ok: false, alreadyUsed: false, error };
}

/**
 * Called once a payment reaches 'approved' (manual decision or gateway fulfilment). Reads the
 * coupon snapshot stored on payment_submissions and writes the redemption row. A duplicate
 * single-use attempt is swallowed — the plan is already active, so retrying must not 500.
 */
export async function redeemCouponForSubmission(submissionId: string, ownerId: string): Promise<void> {
  const { data: row } = await supabaseAdminEngine
    .from('payment_submissions')
    .select('coupon_id, coupon_discount')
    .eq('id', submissionId)
    .maybeSingle();
  if (!row?.coupon_id) return;
  const { data: coupon } = await supabaseAdminEngine
    .from('subscription_coupons')
    .select('usage_mode')
    .eq('id', row.coupon_id)
    .maybeSingle();
  await recordCouponRedemption({
    couponId: row.coupon_id,
    ownerId,
    submissionId,
    discountAmount: Number(row.coupon_discount || 0),
    singleUse: coupon?.usage_mode === 'single_per_user',
  });
}
