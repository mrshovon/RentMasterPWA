-- =====================================================================================
-- ONBOARDING ITEM DELETE REQUESTS — additive, reversible, audit-preserving.
--
-- A duplicate or wrong checklist item is NOT wiped on approval. It is marked deleted with its
-- reason, timestamps and full history intact:
--   * tenant sees the item labelled "Deleted by owner" (no submit action)
--   * owner sees a "Deleted items" list of what was removed
--   * only the super admin can approve/reject the request
--
-- Adds only nullable/defaulted columns and one CHECK widening; drops nothing.
-- Idempotent and safe to re-run.
-- =====================================================================================

alter table public.onboarding_items
  add column if not exists delete_requested boolean not null default false,
  add column if not exists delete_reason text,
  add column if not exists delete_requested_at timestamptz,
  add column if not exists delete_requested_by text,
  add column if not exists deleted boolean not null default false,
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by text,
  add column if not exists delete_rejection_reason text;

-- Widen the status CHECK to include 'deleted' without dropping the original constraint name
-- blindly; match by its definition, exactly as ADD_UDDOKTAPAY.sql does for other base CHECKs.
do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.onboarding_items'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%status%' || '%pending%' || '%confirmed%'
      and pg_get_constraintdef(oid) not like '%deleted%'
  loop
    execute format('alter table public.onboarding_items drop constraint %I', c);
  end loop;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.onboarding_items'::regclass
      and pg_get_constraintdef(oid) like '%status%' and pg_get_constraintdef(oid) like '%deleted%'
  ) then
    alter table public.onboarding_items
      add constraint onboarding_items_status_check
      check (status in ('pending', 'submitted', 'confirmed', 'rerequested', 'deleted'));
  end if;
end $$;

-- Append-only history actions for the delete workflow.
do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.onboarding_item_history'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%action%'
      and pg_get_constraintdef(oid) not like '%delete_approved%'
  loop
    execute format('alter table public.onboarding_item_history drop constraint %I', c);
  end loop;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.onboarding_item_history'::regclass
      and pg_get_constraintdef(oid) like '%delete_approved%'
  ) then
    alter table public.onboarding_item_history
      add constraint onboarding_item_history_action_check
      check (action in ('created', 'submitted', 'confirmed', 'rerequested',
                        'delete_requested', 'delete_approved', 'delete_rejected'));
  end if;
end $$;

create index if not exists onboarding_items_delete_requests_idx
  on public.onboarding_items (delete_requested, owner_id)
  where delete_requested and not deleted;
