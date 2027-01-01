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
export type CouponVisibility = 'public' | 'specific_user' | 'hidden';

export interface CouponRow {
  id: string;
  code: string;
  discount_type: DiscountType;
  discount_value: number;
  usage_mode: UsageMode;
  visibility: CouponVisibility;
  target_owner_id: string | null;
  active: boolean;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Safe display shape for the owner's coupon picker — no internal ids or targeting data. */
export interface AvailableCoupon {
  code: string;
  discountType: DiscountType;
  discountValue: number;
  usageMode: UsageMode;
  discount: number;
  payable: number;
  free: boolean;
  expiresAt: string | null;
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
  'Subscription coupons are not provisioned yet — run ADD_SUBSCRIPTION_COUPONS.sql and ADD_COUPON_VISIBILITY.sql first.';

/** One discount formula for the picker, the quote, and every payment path. */
export function couponDiscountFor(baseAmount: number, coupon: Pick<CouponRow, 'discount_type' | 'discount_value'>): number {
  const listAmount = roundMoney(baseAmount);
  const raw = coupon.discount_type === 'percent'
    ? listAmount * Number(coupon.discount_value) / 100
    : Number(coupon.discount_value);
  return roundMoney(Math.max(0, Math.min(listAmount, raw)));
}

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
  // Hidden codes are never listed, but remain valid when typed. A code aimed at one owner is
  // rejected for everyone else — visibility is a control, not a secret for specific_user.
  if (row.visibility === 'specific_user' && row.target_owner_id !== ownerId) {
    return { ok: false, error: 'This coupon is not available for your account.', status: 403, code: 'COUPON_NOT_FOR_YOU' };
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
  const discount = couponDiscountFor(listAmount, row);
  const payable = roundMoney(Math.max(0, listAmount - discount));
  return { ok: true, coupon: row, listAmount, discount, payable, free: payable === 0 };
}

/**
 * Codes shown in the owner's picker: active, unexpired, visible to this owner (public or their
 * own specific_user codes), and not already redeemed under once_per_user rules. Hidden codes
 * never appear here — they are usable only by typing the exact code.
 */
export async function availableCouponsForOwner(
  ownerId: string,
  baseAmount: number,
): Promise<AvailableCoupon[]> {
  const [{ data: coupons, error }, { data: used }] = await Promise.all([
    supabaseAdminEngine.from('subscription_coupons')
      .select('*')
      .eq('active', true)
      .in('visibility', ['public', 'specific_user'])
      .order('created_at', { ascending: false }),
    supabaseAdminEngine.from('coupon_redemptions')
      .select('coupon_id')
      .eq('owner_id', ownerId)
      .eq('single_use', true),
  ]);
  if (isCouponSchemaError(error)) throw Object.assign(new Error(COUPON_SCHEMA_MESSAGE), { code: error.code });
  if (error) throw error;
  const usedIds = new Set((used || []).map((r) => r.coupon_id));
  const now = Date.now();
  const listAmount = roundMoney(baseAmount);
  const out: AvailableCoupon[] = [];
  for (const raw of coupons || []) {
    const c = raw as CouponRow;
    if (c.visibility === 'specific_user' && c.target_owner_id !== ownerId) continue;
    if (c.expires_at && new Date(c.expires_at).getTime() < now) continue;
    if (c.usage_mode === 'single_per_user' && usedIds.has(c.id)) continue;
    const discount = couponDiscountFor(listAmount, c);
    out.push({
      code: c.code,
      discountType: c.discount_type,
      discountValue: Number(c.discount_value),
      usageMode: c.usage_mode,
      discount,
      payable: roundMoney(Math.max(0, listAmount - discount)),
      free: discount >= listAmount,
      expiresAt: c.expires_at,
    });
  }
  return out;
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
