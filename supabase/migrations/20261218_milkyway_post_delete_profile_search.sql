begin;

alter table public.mw_profiles
  add column if not exists username text,
  add column if not exists display_name text,
  add column if not exists avatar_url text,
  add column if not exists cover_url text,
  add column if not exists bio text,
  add column if not exists is_private boolean not null default false,
  add column if not exists username_auto_generated boolean not null default false,
  add column if not exists username_updated_at timestamptz;

alter table public.mw_profiles enable row level security;

grant select (id, username, display_name, avatar_url, cover_url, bio) on table public.mw_profiles to anon, authenticated;
grant insert (id, username, display_name, avatar_url, cover_url, bio) on table public.mw_profiles to authenticated;
grant update (username, display_name, avatar_url, cover_url, bio) on table public.mw_profiles to authenticated;
grant insert (username_auto_generated, username_updated_at) on table public.mw_profiles to authenticated;
grant update (username_auto_generated, username_updated_at) on table public.mw_profiles to authenticated;

do $$
declare
  profile_column text;
begin
  foreach profile_column in array array['username_auto_generated', 'username_updated_at', 'role', 'status', 'interests', 'is_admin', 'allow_messages'] loop
    if exists (
      select 1 from information_schema.columns c
      where c.table_schema = 'public' and c.table_name = 'mw_profiles' and c.column_name = profile_column
    ) then
      execute format('grant select (%I) on table public.mw_profiles to authenticated', profile_column);
    end if;
  end loop;

  if exists (
    select 1 from information_schema.columns c
    where c.table_schema = 'public' and c.table_name = 'mw_profiles' and c.column_name = 'full_name'
  ) then
    execute 'grant select (full_name) on table public.mw_profiles to anon, authenticated';
  end if;
end;
$$;

drop policy if exists mw_profiles_public_search on public.mw_profiles;
create policy mw_profiles_public_search
on public.mw_profiles
for select
to anon, authenticated
using (
  coalesce(is_private, false) = false
  or id::text = (select auth.uid())::text
);

drop policy if exists mw_profiles_insert_self on public.mw_profiles;
create policy mw_profiles_insert_self
on public.mw_profiles
for insert
to authenticated
with check (id::text = (select auth.uid())::text);

drop policy if exists mw_profiles_update_self on public.mw_profiles;
create policy mw_profiles_update_self
on public.mw_profiles
for update
to authenticated
using (id::text = (select auth.uid())::text)
with check (id::text = (select auth.uid())::text);

insert into storage.buckets(id, name, public)
values ('portfolio', 'portfolio', true)
on conflict (id) do update set public = true;

grant select, insert, update, delete on table storage.objects to authenticated;

drop policy if exists mw_portfolio_owner_select on storage.objects;
create policy mw_portfolio_owner_select
on storage.objects
for select
to authenticated
using (
  bucket_id = 'portfolio'
  and (storage.foldername(name))[1] = 'milkyway'
  and (storage.foldername(name))[2] = auth.uid()::text
);

drop policy if exists mw_portfolio_owner_insert on storage.objects;
create policy mw_portfolio_owner_insert
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'portfolio'
  and (storage.foldername(name))[1] = 'milkyway'
  and (storage.foldername(name))[2] = auth.uid()::text
);

drop policy if exists mw_portfolio_owner_update on storage.objects;
create policy mw_portfolio_owner_update
on storage.objects
for update
to authenticated
using (
  bucket_id = 'portfolio'
  and (storage.foldername(name))[1] = 'milkyway'
  and (storage.foldername(name))[2] = auth.uid()::text
)
with check (
  bucket_id = 'portfolio'
  and (storage.foldername(name))[1] = 'milkyway'
  and (storage.foldername(name))[2] = auth.uid()::text
);

drop policy if exists mw_portfolio_owner_delete on storage.objects;
create policy mw_portfolio_owner_delete
on storage.objects
for delete
to authenticated
using (
  bucket_id = 'portfolio'
  and (storage.foldername(name))[1] = 'milkyway'
  and (storage.foldername(name))[2] = auth.uid()::text
);

grant select, delete on table public.mw_posts to authenticated;
alter table public.mw_posts enable row level security;

drop policy if exists mw_posts_delete on public.mw_posts;
create policy mw_posts_delete
on public.mw_posts
for delete
to authenticated
using (author_id::text = (select auth.uid())::text);

create or replace function public.mw_cleanup_post_children()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if pg_catalog.to_regclass('public.mw_signals') is not null then
    execute 'delete from public.mw_signals where post_id = $1' using old.id;
  end if;
  if pg_catalog.to_regclass('public.mw_saves') is not null then
    execute 'delete from public.mw_saves where post_id = $1' using old.id;
  end if;
  if pg_catalog.to_regclass('public.mw_echoes') is not null then
    execute 'delete from public.mw_echoes where post_id = $1' using old.id;
  end if;
  if pg_catalog.to_regclass('public.mw_post_files') is not null then
    execute 'delete from public.mw_post_files where post_id = $1' using old.id;
  end if;
  if pg_catalog.to_regclass('public.mw_post_watermarks') is not null then
    execute 'delete from public.mw_post_watermarks where post_id = $1' using old.id;
  end if;
  return old;
end;
$$;

revoke all on function public.mw_cleanup_post_children() from public, anon, authenticated;
drop trigger if exists mw_posts_cleanup_children on public.mw_posts;
create trigger mw_posts_cleanup_children
before delete on public.mw_posts
for each row execute function public.mw_cleanup_post_children();

commit;
notify pgrst, 'reload schema';
