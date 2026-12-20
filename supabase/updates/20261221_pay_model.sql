-- Keep this additive schema on code rollback. NULL denotes a legacy tariff.
begin;
set local lock_timeout = '3s';
alter table public.shifts add column pay_model jsonb;

create function public.guard_shift_model() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  model text := nullif(current_setting('mypay.daily_model', true), '');
begin
  if model is not null then new.pay_model := model::jsonb; end if;
  if new.pay_model is not null and (
    (new.pay_model->'v') is distinct from '2'::jsonb or
    jsonb_typeof(new.pay_model->'meal') is distinct from 'boolean' or
    jsonb_typeof(new.pay_model->'revision') is distinct from 'number' or
    (new.pay_model->>'revision')::bigint < 1 or new.piece_rate is null
  ) then raise exception 'Invalid shift model'; end if;
  if tg_op = 'UPDATE' then
    if (old.pay_model is null) <> (new.pay_model is null) or
      (old.pay_model is not null and (
        (new.pay_model->>'revision')::bigint <= (old.pay_model->>'revision')::bigint or
        new.piece_rate is distinct from old.piece_rate or
        new.is_holiday is distinct from old.is_holiday
      )) then raise exception 'Refresh client before editing shift'; end if;
  end if;
  return new;
end;
$$;
create trigger shifts_model before insert or update on public.shifts
for each row execute function public.guard_shift_model();

-- Reuse the existing service-only RPC, including its link, retry and version
-- checks. Pass the snapshot to its trigger only for the duration of this call.
create function public.telegram_save_daily_v2(
  p_update_id bigint, p_chat_id bigint, p_user_id uuid, p_date date,
  p_expected timestamptz, p_shift jsonb
) returns jsonb language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  result jsonb;
  prior text := current_setting('mypay.daily_model', true);
begin
  perform set_config('mypay.daily_model', coalesce(p_shift->>'pay_model',''), true);
  result := public.telegram_save_daily_total(p_update_id,p_chat_id,p_user_id,p_date,p_expected,p_shift);
  perform set_config('mypay.daily_model', coalesce(prior,''), true);
  return result;
end;
$$;
revoke all on function public.telegram_save_daily_v2(bigint,bigint,uuid,date,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.telegram_save_daily_v2(bigint,bigint,uuid,date,timestamptz,jsonb) to service_role;
commit;
