-- Restore the LIVE member table when an earlier migration was not applied, and
-- keep its indexes, permissions, policies, and realtime publication aligned.
begin;

create table if not exists public.mw_live_room_members (
  room_id uuid,
  room_name text not null,
  user_id uuid not null,
  name text not null default 'MilkyWay user',
  avatar text not null default '',
  state text not null default 'viewer' check (state in ('viewer', 'pending', 'speaker')),
  host_muted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (room_name, user_id)
);

alter table public.mw_live_room_members
  add column if not exists room_id uuid;

alter table public.mw_live_room_members
  add column if not exists updated_at timestamptz;

do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'mw_live_room_members'
      and column_name = 'created_at'
  ) then
    execute 'update public.mw_live_room_members
      set updated_at = coalesce(updated_at, created_at::timestamptz, now())
      where updated_at is null';
  else
    update public.mw_live_room_members
    set updated_at = now()
    where updated_at is null;
  end if;
end;
$$;

alter table public.mw_live_room_members
  alter column updated_at set default now(),
  alter column updated_at set not null;

delete from public.mw_live_room_members as member
using (
  select ctid,
         row_number() over (
           partition by room_name, user_id
           order by updated_at desc nulls last, ctid desc
         ) as row_number
  from public.mw_live_room_members
) as duplicate
where member.ctid = duplicate.ctid
  and duplicate.row_number > 1;

create unique index if not exists mw_live_room_members_room_user_uidx
  on public.mw_live_room_members (room_name, user_id);
create index if not exists mw_live_room_members_updated_idx
  on public.mw_live_room_members (room_name, updated_at desc);

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.mw_live_room_members'::regclass
      and conname = 'mw_live_room_members_state_check'
  ) then
    alter table public.mw_live_room_members
      add constraint mw_live_room_members_state_check
      check (state in ('viewer', 'pending', 'speaker'));
  end if;
end;
$$;

alter table public.mw_live_room_members enable row level security;
revoke all on public.mw_live_room_members from public, anon;
grant select, insert, update, delete on public.mw_live_room_members to authenticated;

drop policy if exists mw_live_members_read on public.mw_live_room_members;
create policy mw_live_members_read on public.mw_live_room_members
  for select to authenticated
  using (public.mw_live_room_is_active(room_name));

drop policy if exists mw_live_members_self on public.mw_live_room_members;
drop policy if exists mw_live_members_self_insert on public.mw_live_room_members;
create policy mw_live_members_self_insert on public.mw_live_room_members
  for insert to authenticated
  with check (
    public.mw_live_room_is_active(room_name)
    and user_id = (select auth.uid())
    and state in ('viewer', 'pending')
    and host_muted = false
  );

drop policy if exists mw_live_members_self_update on public.mw_live_room_members;
create policy mw_live_members_self_update on public.mw_live_room_members
  for update to authenticated
  using (
    public.mw_live_room_is_active(room_name)
    and user_id = (select auth.uid())
  )
  with check (
    public.mw_live_room_is_active(room_name)
    and user_id = (select auth.uid())
    and state in ('viewer', 'pending')
    and host_muted = false
  );

drop policy if exists mw_live_members_host on public.mw_live_room_members;
drop policy if exists mw_live_members_host_update on public.mw_live_room_members;
create policy mw_live_members_host_update on public.mw_live_room_members
  for update to authenticated
  using (
    public.mw_live_room_is_active(room_name)
    and public.mw_is_live_host(room_name)
  )
  with check (
    public.mw_live_room_is_active(room_name)
    and public.mw_is_live_host(room_name)
  );

drop policy if exists mw_live_members_self_delete on public.mw_live_room_members;
create policy mw_live_members_self_delete on public.mw_live_room_members
  for delete to authenticated
  using (
    public.mw_live_room_is_active(room_name)
    and user_id = (select auth.uid())
  );

drop policy if exists mw_live_members_host_delete on public.mw_live_room_members;
create policy mw_live_members_host_delete on public.mw_live_room_members
  for delete to authenticated
  using (
    public.mw_live_room_is_active(room_name)
    and public.mw_is_live_host(room_name)
  );

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'mw_live_room_members'
    ) then
    alter publication supabase_realtime add table public.mw_live_room_members;
  end if;
end;
$$;

commit;
notify pgrst, 'reload schema';
