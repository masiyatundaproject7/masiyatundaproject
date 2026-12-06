-- Align multi-guest settings with the live session while preserving the JSON settings used by older clients.
begin;

create table if not exists public.mw_live_room_settings (
  room_name text primary key,
  room_id uuid,
  host_id uuid not null,
  settings jsonb not null default '{}'::jsonb,
  guest_layout integer not null default 9,
  auto_accept_requests boolean not null default false,
  who_can_join text not null default 'followers',
  updated_at timestamptz not null default now()
);

alter table public.mw_live_room_settings
  add column if not exists room_name text,
  add column if not exists room_id uuid,
  add column if not exists host_id uuid,
  add column if not exists settings jsonb not null default '{}'::jsonb,
  add column if not exists guest_layout integer,
  add column if not exists auto_accept_requests boolean,
  add column if not exists who_can_join text,
  add column if not exists updated_at timestamptz not null default now();

drop policy if exists mw_live_settings_read on public.mw_live_room_settings;
drop policy if exists mw_live_settings_host on public.mw_live_room_settings;

alter table public.mw_live_room_settings
  alter column room_id drop default,
  alter column host_id drop default,
  alter column guest_layout drop default,
  alter column auto_accept_requests drop default,
  alter column who_can_join drop default,
  alter column room_id drop not null,
  alter column host_id drop not null;

alter table public.mw_live_room_settings
  alter column room_id type uuid using case
    when coalesce(room_id::text, '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then room_id::text::uuid
    else null
  end,
  alter column host_id type uuid using case
    when coalesce(host_id::text, '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then host_id::text::uuid
    else null
  end,
  alter column guest_layout type integer using case
    when coalesce(guest_layout::text, '') ~ '^[0-9]{1,9}$'
      then greatest(2, least(9, guest_layout::text::integer))
    else 9
  end,
  alter column auto_accept_requests type boolean using
    lower(coalesce(auto_accept_requests::text, '')) in ('true', 't', 'yes', '1'),
  alter column who_can_join type text using who_can_join::text;

update public.mw_live_room_settings as room_settings
set room_name = session.room_name,
    host_id = coalesce(room_settings.host_id, session.host_id),
    room_id = coalesce(room_settings.room_id, session.id)
from public.mw_video_live_sessions as session
where room_settings.room_id = session.id
  and room_settings.room_name is null;

update public.mw_live_room_settings as room_settings
set room_id = coalesce(room_settings.room_id, session.id),
    host_id = coalesce(room_settings.host_id, session.host_id)
from public.mw_video_live_sessions as session
where room_settings.room_name = session.room_name;

do $$
begin
  if exists (
    select 1
    from public.mw_live_room_settings
    where host_id is null
  ) then
    raise notice 'Some settings rows have no matching live session; host_id remains nullable for those legacy rows.';
  else
    alter table public.mw_live_room_settings
      alter column host_id set not null;
  end if;
end
$$;

update public.mw_live_room_settings
set settings = coalesce(settings, '{}'::jsonb),
    guest_layout = case
      when coalesce(settings ->> 'layout', '') ~ '^[0-9]{1,9}$'
        then greatest(2, least(9, (settings ->> 'layout')::integer))
      else coalesce(guest_layout, 9)
    end,
    auto_accept_requests = case
      when coalesce(settings ->> 'autoAcceptRequests', settings ->> 'auto_accept_requests') in ('true', 'false')
        then coalesce(settings ->> 'autoAcceptRequests', settings ->> 'auto_accept_requests') = 'true'
      when settings ? 'admission'
        then settings ->> 'admission' = 'open'
      else coalesce(auto_accept_requests, false)
    end,
    who_can_join = case
      when coalesce(settings ->> 'whoCanJoin', settings ->> 'who_can_join') in ('everyone', 'followers', 'friends', 'gifters')
        then coalesce(settings ->> 'whoCanJoin', settings ->> 'who_can_join')
      when settings ->> 'admission' = 'open'
        then 'everyone'
      when who_can_join in ('everyone', 'followers', 'friends', 'gifters')
        then who_can_join
      else 'followers'
    end,
    updated_at = coalesce(updated_at, now());

update public.mw_live_room_settings
set settings = jsonb_set(
  jsonb_set(
    jsonb_set(
      jsonb_set(coalesce(settings, '{}'::jsonb), '{layout}', to_jsonb(guest_layout)),
      '{autoAcceptRequests}', to_jsonb(auto_accept_requests)
    ),
    '{whoCanJoin}', to_jsonb(who_can_join)
  ),
  '{admission}',
  to_jsonb(case
    when auto_accept_requests then 'open'
    when settings ->> 'admission' = 'broadcast' then 'broadcast'
    else 'approval'
  end)
);

alter table public.mw_live_room_settings
  alter column settings set default '{}'::jsonb,
  alter column settings set not null,
  alter column guest_layout set default 9,
  alter column guest_layout set not null,
  alter column auto_accept_requests set default false,
  alter column auto_accept_requests set not null,
  alter column who_can_join set default 'followers',
  alter column who_can_join set not null,
  alter column updated_at set default now(),
  alter column updated_at set not null;

with duplicate_rows as (
  select ctid,
         row_number() over (partition by room_name order by updated_at desc nulls last, ctid desc) as row_number
  from public.mw_live_room_settings
  where room_name is not null
)
delete from public.mw_live_room_settings as room_settings
using duplicate_rows
where room_settings.ctid = duplicate_rows.ctid
  and duplicate_rows.row_number > 1;

create unique index if not exists mw_live_room_settings_room_name_key
  on public.mw_live_room_settings (room_name);
create index if not exists mw_live_room_settings_room_id_idx
  on public.mw_live_room_settings (room_id);

create or replace function public.mw_is_live_host(room text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1
    from public.mw_video_live_sessions as session
    where session.room_name = room and session.host_id = auth.uid()
  );
$$;
grant execute on function public.mw_is_live_host(text) to authenticated;

alter table public.mw_live_room_settings enable row level security;
drop policy if exists mw_live_settings_read on public.mw_live_room_settings;
create policy mw_live_settings_read on public.mw_live_room_settings
  for select to authenticated using (true);
drop policy if exists mw_live_settings_host on public.mw_live_room_settings;
create policy mw_live_settings_host on public.mw_live_room_settings
  for all to authenticated
  using (public.mw_is_live_host(room_name))
  with check (public.mw_is_live_host(room_name) and host_id = auth.uid());
revoke all on public.mw_live_room_settings from anon;
grant select, insert, update, delete on public.mw_live_room_settings to authenticated;

commit;
notify pgrst, 'reload schema';
