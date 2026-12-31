-- =====================================================================================
-- SUBSCRIPTION COUPONS — additive, reversible.
--
-- Admin-created discount codes for paid subscription purchases:
--   discount_type  'percent' (1..100) or 'amount' (fixed BDT)
--   usage_mode     'multi' (anyone, unlimited) or 'single_per_user' (each owner once)
--
-- Coupon fields on payment_submissions record the quote that was actually charged, so gateway
-- amount verification, admin approval and refunds all use the discounted amount. A redemption is
-- written only when a payment is approved / fulfilled, never on an abandoned checkout.
-- Both new tables have RLS on with no policies and grants revoked from anon/authenticated.
-- Drops nothing; safe to re-run.
-- =====================================================================================

create table if not exists public.subscription_coupons (
  id             uuid primary key,
  code           text not null unique,
  discount_type  text not null check (discount_type in ('percent', 'amount')),
  discount_value numeric not null check (
    discount_value > 0 and (discount_type = 'amount' or discount_value <= 100)
  ),
  usage_mode     text not null default 'multi'
                   check (usage_mode in ('multi', 'single_per_user')),
  active         boolean not null default true,
  expires_at     timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index if not exists subscription_coupons_active_idx
  on public.subscription_coupons (active, code);

create table if not exists public.coupon_redemptions (
  id              uuid primary key,
  coupon_id       uuid not null references public.subscription_coupons(id) on delete restrict,
  owner_id        uuid not null,
  submission_id   uuid,
  discount_amount numeric not null default 0,
  single_use      boolean not null default false,
  created_at      timestamptz not null default now()
);

create index if not exists coupon_redemptions_coupon_idx
  on public.coupon_redemptions (coupon_id, created_at desc);
create index if not exists coupon_redemptions_owner_idx
  on public.coupon_redemptions (owner_id, created_at desc);
-- Database-level guarantee for 'single_per_user', including concurrent approvals/fulfilments.
create unique index if not exists coupon_redemptions_single_use_uidx
  on public.coupon_redemptions (coupon_id, owner_id) where single_use;

alter table public.payment_submissions
  add column if not exists coupon_code text,
  add column if not exists coupon_id uuid,
  add column if not exists list_amount numeric,
  add column if not exists coupon_discount numeric;

alter table public.subscription_coupons enable row level security;
alter table public.coupon_redemptions  enable row level security;
revoke all on public.subscription_coupons, public.coupon_redemptions from anon, authenticated;
