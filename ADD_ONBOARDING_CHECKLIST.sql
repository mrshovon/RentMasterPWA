-- =====================================================================================
-- TENANT ONBOARDING CHECKLIST & DOCUMENT HANDOVER
--
-- Additive only: three new tables, no existing columns, enums or policies altered.
--   onboarding_templates   - reusable owner-scoped item name lists
--   onboarding_items       - one row per checklist item per tenant/lease, with the CURRENT
--                            submission, version, status and confirmation/rerequest timestamps
--   onboarding_item_history - append-only log of every submission, confirmation and re-request;
--                            never erased, so an owner re-requesting a confirmed item keeps
--                            the full history
--
-- ID types: `tenants.id` is uuid; `owner_id` is the owner's auth uid (uuid). Both are
-- intentionally NOT foreign keys, matching password_reset_history / terms_acceptances / plan_events:
-- an audit/checklist row must never be un-writable because of a profile or tenant constraint,
-- and lib/account-purge.ts is the ordered cleanup list.
--
-- Idempotent and safe to re-run. RLS on, no policies, grants revoked from anon/authenticated.
-- =====================================================================================

create table if not exists public.onboarding_templates (
  id          uuid primary key,
  owner_id    uuid not null,
  name        text not null,
  items       text[] not null default '{}'::text[],
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists onboarding_templates_owner_idx
  on public.onboarding_templates (owner_id, created_at desc);

create table if not exists public.onboarding_items (
  id                  uuid primary key,
  owner_id            uuid not null,
  tenant_id           uuid not null,
  title               text not null,
  submission_type     text not null default 'physical_handover'
                        check (submission_type in ('file', 'physical_handover')),
  file_url            text,
  file_name           text,
  status              text not null default 'pending'
                        check (status in ('pending', 'submitted', 'confirmed', 'rerequested')),
  version             integer not null default 1,
  rerequest_reason    text,
  note                text,
  submitted_at        timestamptz,
  confirmed_at        timestamptz,
  confirmed_by        text,
  rerequested_at      timestamptz,
  rerequested_by      text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists onboarding_items_tenant_idx
  on public.onboarding_items (tenant_id, created_at);
create index if not exists onboarding_items_owner_idx
  on public.onboarding_items (owner_id, status, created_at desc);

create table if not exists public.onboarding_item_history (
  id            uuid primary key,
  item_id       uuid not null,
  tenant_id     uuid not null,
  actor_id      text not null,
  actor_role    text not null,
  action        text not null check (action in ('created', 'submitted', 'confirmed', 'rerequested')),
  version       integer not null,
  submission_type text,
  file_url      text,
  file_name     text,
  note          text,
  reason        text,
  created_at    timestamptz not null default now()
);

create index if not exists onboarding_item_history_item_idx
  on public.onboarding_item_history (item_id, created_at asc);
create index if not exists onboarding_item_history_tenant_idx
  on public.onboarding_item_history (tenant_id, created_at desc);

alter table public.onboarding_templates    enable row level security;
alter table public.onboarding_items        enable row level security;
alter table public.onboarding_item_history enable row level security;
-- NO policies: the service-role backend bypasses RLS, and browsers never touch these tables.
revoke all on public.onboarding_templates, public.onboarding_items, public.onboarding_item_history from anon, authenticated;
