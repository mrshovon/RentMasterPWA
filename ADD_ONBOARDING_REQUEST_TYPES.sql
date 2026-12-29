-- =====================================================================================
-- ONBOARDING REQUEST TYPES — additive, reversible.
--
-- Owner explicitly requests per checklist item:
--   'photo'     -> tenant uploads a file/photo
--   'hard_copy' -> tenant ticks "I handed over the hard copy"
--   'both'      -> tenant uploads a photo AND ticks the hard-copy checkbox, then submits
--                  for confirmation
--
-- Adds only defaulted/nullable columns and widens the submission_type CHECK. Drops nothing;
-- existing rows keep 'photo' as their default and remain fully valid. RLS/policies unchanged.
-- =====================================================================================

alter table public.onboarding_items
  add column if not exists request_type text not null default 'photo'
    check (request_type in ('photo', 'hard_copy', 'both')),
  add column if not exists hard_copy_confirmed boolean not null default false,
  add column if not exists hard_copy_at timestamptz;

-- Widen submission_type so a hard-copy-only (or both) submission is recorded honestly.
do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.onboarding_items'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%submission_type%'
      and pg_get_constraintdef(oid) not like '%both%'
  loop
    execute format('alter table public.onboarding_items drop constraint %I', c);
  end loop;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.onboarding_items'::regclass
      and pg_get_constraintdef(oid) like '%submission_type%'
      and pg_get_constraintdef(oid) like '%both%'
  ) then
    alter table public.onboarding_items
      add constraint onboarding_items_submission_type_check
      check (submission_type in ('file', 'physical_handover', 'both'));
  end if;
end $$;
