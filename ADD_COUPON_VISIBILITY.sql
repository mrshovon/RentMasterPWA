-- =====================================================================================
-- COUPON VISIBILITY — additive, reversible.
--
-- Controls whether a coupon appears in the owner's coupon picker:
--   'public'        -> listed to every owner
--   'specific_user' -> listed and usable only by target_owner_id
--   'hidden'        -> never listed; usable only when the exact code is typed (e.g. team)
--
-- Drops nothing; existing coupons default to 'public'. RLS/policies unchanged.
-- =====================================================================================

alter table public.subscription_coupons
  add column if not exists visibility text not null default 'public'
    check (visibility in ('public', 'specific_user', 'hidden')),
  add column if not exists target_owner_id uuid;

create index if not exists subscription_coupons_target_owner_idx
  on public.subscription_coupons (target_owner_id)
  where visibility = 'specific_user';
