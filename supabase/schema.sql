-- Salakivi Treening — Supabase skeem
-- Käivita Supabase SQL Editoris (üks kord projekti kohta).

create table if not exists public.user_app_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create or replace function public.set_user_app_state_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists user_app_state_updated_at on public.user_app_state;
create trigger user_app_state_updated_at
before update on public.user_app_state
for each row
execute function public.set_user_app_state_updated_at();

alter table public.user_app_state enable row level security;

drop policy if exists "Users read own state" on public.user_app_state;
create policy "Users read own state"
  on public.user_app_state
  for select
  using (auth.uid() = user_id);

drop policy if exists "Users insert own state" on public.user_app_state;
create policy "Users insert own state"
  on public.user_app_state
  for insert
  with check (auth.uid() = user_id);

drop policy if exists "Users update own state" on public.user_app_state;
create policy "Users update own state"
  on public.user_app_state
  for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- Admin + näidiskava (uued kasutajad saavad Argo kavad)
-- ---------------------------------------------------------------------------

create or replace function public.is_salakivi_admin()
returns boolean
language sql
stable
as $$
  select lower(coalesce(auth.jwt() ->> 'email', '')) in ('salaargo@gmail.com');
$$;

create table if not exists public.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email text,
  display_name text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

drop policy if exists "Users read own profile" on public.profiles;
create policy "Users read own profile"
  on public.profiles
  for select
  using (auth.uid() = user_id or public.is_salakivi_admin());

drop policy if exists "Users upsert own profile" on public.profiles;
create policy "Users upsert own profile"
  on public.profiles
  for insert
  with check (auth.uid() = user_id);

drop policy if exists "Users update own profile" on public.profiles;
create policy "Users update own profile"
  on public.profiles
  for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
begin
  v_name := nullif(btrim(coalesce(new.raw_user_meta_data ->> 'display_name', '')), '');
  insert into public.profiles (user_id, email, display_name, created_at, last_seen_at)
  values (new.id, new.email, v_name, now(), now())
  on conflict (user_id) do update
    set
      email = excluded.email,
      display_name = coalesce(public.profiles.display_name, excluded.display_name);
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create table if not exists public.program_template (
  id int primary key default 1 check (id = 1),
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null
);

drop trigger if exists program_template_updated_at on public.program_template;
create trigger program_template_updated_at
before update on public.program_template
for each row
execute function public.set_user_app_state_updated_at();

alter table public.program_template enable row level security;

drop policy if exists "Authenticated read program template" on public.program_template;
create policy "Authenticated read program template"
  on public.program_template
  for select
  to authenticated
  using (true);

drop policy if exists "Admin write program template" on public.program_template;
create policy "Admin write program template"
  on public.program_template
  for insert
  with check (public.is_salakivi_admin());

drop policy if exists "Admin update program template" on public.program_template;
create policy "Admin update program template"
  on public.program_template
  for update
  using (public.is_salakivi_admin())
  with check (public.is_salakivi_admin());

grant select, insert, update on public.profiles to authenticated;
grant select, insert, update on public.program_template to authenticated;
grant execute on function public.is_salakivi_admin() to authenticated;

create table if not exists public.live_remote (
  user_id uuid primary key references auth.users (id) on delete cascade,
  snap jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.live_remote enable row level security;

drop policy if exists "Users read own live" on public.live_remote;
create policy "Users read own live"
  on public.live_remote
  for select
  using (auth.uid() = user_id);

drop policy if exists "Users upsert own live" on public.live_remote;
create policy "Users upsert own live"
  on public.live_remote
  for insert
  with check (auth.uid() = user_id);

drop policy if exists "Users update own live" on public.live_remote;
create policy "Users update own live"
  on public.live_remote
  for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

grant select, insert, update on public.live_remote to authenticated;

create or replace function public.apply_program_template_to_user(target_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  tmpl jsonb;
  existing jsonb;
  merged jsonb;
begin
  if not public.is_salakivi_admin() then
    raise exception 'Ainult admin saab näidiskava anda';
  end if;
  if target_user_id is null then
    raise exception 'Kasutaja puudub';
  end if;

  select state into tmpl from public.program_template where id = 1;
  if tmpl is null then
    raise exception 'Näidiskava puudub';
  end if;

  select state into existing from public.user_app_state where user_id = target_user_id;
  merged := tmpl || jsonb_build_object('logs', coalesce(existing -> 'logs', '{}'::jsonb));

  insert into public.user_app_state (user_id, state)
  values (target_user_id, merged)
  on conflict (user_id) do update
    set state = excluded.state;
end;
$$;

revoke all on function public.apply_program_template_to_user(uuid) from public;
grant execute on function public.apply_program_template_to_user(uuid) to authenticated;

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

-- Olemasolevad kontod nimekirja
insert into public.profiles (user_id, email, display_name, created_at, last_seen_at)
select
  u.id,
  u.email,
  nullif(btrim(coalesce(u.raw_user_meta_data ->> 'display_name', '')), ''),
  coalesce(u.created_at, now()),
  coalesce(s.updated_at, u.last_sign_in_at, u.created_at, now())
from auth.users u
left join public.user_app_state s on s.user_id = u.id
on conflict (user_id) do update
  set
    email = excluded.email,
    display_name = coalesce(public.profiles.display_name, excluded.display_name),
    last_seen_at = greatest(public.profiles.last_seen_at, excluded.last_seen_at);

-- Argo praegused kavad näidiseks (logideta), kui tal on juba pilveandmed
insert into public.program_template (id, state, updated_by)
select
  1,
  coalesce(jsonb_set(s.state, '{logs}', '{}'::jsonb), '{}'::jsonb),
  s.user_id
from public.user_app_state s
join auth.users u on u.id = s.user_id
where lower(u.email) = 'salaargo@gmail.com'
on conflict (id) do update
  set
    state = excluded.state,
    updated_by = excluded.updated_by;

-- Apple Watch lühike paarikood (kell ei suuda pikka JWT-linki avada)
-- Täielik kood: supabase/migration_watch_pair.sql
