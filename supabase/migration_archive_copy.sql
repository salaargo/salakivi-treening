-- Salakivi Treening — kava kopeerimine teise kasutaja pealt + nädala arhiiv
-- Ohutu uuesti käivitada. Käivita Supabase SQL Editoris (admin).

create or replace function public.copy_program_from_user(
  source_user_id uuid,
  target_user_id uuid default auth.uid()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  src jsonb;
  tgt jsonb;
  archive jsonb;
  entry jsonb;
  merged jsonb;
  week_start text;
begin
  if not public.is_salakivi_admin() then
    raise exception 'Ainult admin saab kava kopeerida';
  end if;
  if source_user_id is null or target_user_id is null then
    raise exception 'Kasutaja puudub';
  end if;
  if source_user_id = target_user_id then
    raise exception 'Allikas ja siht on sama kasutaja';
  end if;

  select state into src from public.user_app_state where user_id = source_user_id;
  if src is null then
    raise exception 'Allika kava puudub';
  end if;

  select state into tgt from public.user_app_state where user_id = target_user_id;
  if tgt is null then
    tgt := '{}'::jsonb;
  end if;

  week_start := to_char(
    (date_trunc('week', timezone('Europe/Tallinn', now())))::date,
    'YYYY-MM-DD'
  );

  entry := jsonb_build_object(
    'weekStart', week_start,
    'savedAt', to_char(timezone('UTC', now()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'label', week_start,
    'plans', coalesce(tgt -> 'plans', '[]'::jsonb),
    'weeks', coalesce(tgt -> 'weeks', '[]'::jsonb),
    'useRotatingWeeks', coalesce(tgt -> 'useRotatingWeeks', 'false'::jsonb),
    'cycleStartDate', coalesce(tgt -> 'cycleStartDate', '""'::jsonb)
  );

  archive := coalesce(tgt -> '__weeklyArchive', '[]'::jsonb);
  if jsonb_typeof(archive) <> 'array' then
    archive := '[]'::jsonb;
  end if;

  archive := jsonb_build_array(entry) || coalesce((
    select jsonb_agg(value)
    from jsonb_array_elements(archive) as t(value)
    where value ->> 'weekStart' is distinct from week_start
  ), '[]'::jsonb);

  if jsonb_array_length(archive) > 8 then
    archive := (
      select jsonb_agg(value)
      from (
        select value
        from jsonb_array_elements(archive) with ordinality as t(value, ord)
        where ord <= 8
      ) clipped
    );
  end if;

  merged := tgt || jsonb_build_object(
    'plans', coalesce(src -> 'plans', tgt -> 'plans'),
    'weeks', coalesce(src -> 'weeks', tgt -> 'weeks'),
    'useRotatingWeeks', coalesce(src -> 'useRotatingWeeks', tgt -> 'useRotatingWeeks'),
    'cycleStartDate', coalesce(src -> 'cycleStartDate', tgt -> 'cycleStartDate'),
    'phases', coalesce(src -> 'phases', tgt -> 'phases'),
    'logs', coalesce(tgt -> 'logs', '{}'::jsonb),
    '__weeklyArchive', archive,
    '__programBackup', coalesce(src -> '__programBackup', src)
  );
  merged := merged - '__live';

  insert into public.user_app_state (user_id, state)
  values (target_user_id, merged)
  on conflict (user_id) do update
    set state = excluded.state;

  return merged;
end;
$$;

revoke all on function public.copy_program_from_user(uuid, uuid) from public;
grant execute on function public.copy_program_from_user(uuid, uuid) to authenticated;
