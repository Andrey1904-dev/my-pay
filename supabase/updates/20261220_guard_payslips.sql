-- Optional for a homogeneous client fleet, required when pre-1.15 tabs can
-- still write whole payloads. Apply after SUPABASE_ULTRA.sql, before Pages.
-- No data backfill. RLS and the caller's permissions are unchanged.
begin;
create or replace function public.mypay_guard_payslips()
returns trigger language plpgsql security invoker set search_path = ''
as $$
declare
  edit_version text := new.payload ->> '_myPaySlipWrite';
begin
  if jsonb_typeof(new.payload) = 'object' then
    new.payload := new.payload - '_myPaySlipWrite';
  end if;
  -- 1.14 also reads the latest updated_at immediately before sending a
  -- stale payload. CAS alone therefore cannot identify its unintended edits.
  if tg_op = 'UPDATE' and old.payload ? 'slips'
     and (new.payload -> 'slips') is distinct from (old.payload -> 'slips')
     and edit_version is distinct from to_char(new.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') then
    if jsonb_typeof(new.payload) <> 'object' then
      raise exception 'Expected an object for My Pay data';
    end if;
    new.payload := jsonb_set(new.payload, '{slips}', old.payload -> 'slips');
  end if;
  return new;
end;
$$;
create or replace trigger mypay_guard_payslips
before insert or update of payload on public.user_app_data
for each row execute function public.mypay_guard_payslips();
commit;
