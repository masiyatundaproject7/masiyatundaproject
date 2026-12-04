begin;

create table if not exists public.mw_follow_notifications (
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null references auth.users(id) on delete cascade,
  actor_id uuid not null references auth.users(id) on delete cascade,
  actor_name text not null default 'MilkyWay',
  created_at timestamptz not null default now(),
  check (recipient_id <> actor_id)
);
create index if not exists mw_follow_notifications_recipient_idx
  on public.mw_follow_notifications (recipient_id, created_at desc);

alter table public.mw_follow_notifications enable row level security;
drop policy if exists mw_follow_notifications_recipient_read on public.mw_follow_notifications;
create policy mw_follow_notifications_recipient_read on public.mw_follow_notifications
  for select to authenticated using (recipient_id = auth.uid());
revoke all on public.mw_follow_notifications from anon, authenticated;
grant select on public.mw_follow_notifications to authenticated;

create or replace function public.mw_notify_new_follower()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_name text;
begin
  if new.follower_id = new.following_id then return new; end if;

  select coalesce(nullif(profile.display_name, ''), nullif(profile.username, ''), 'MilkyWay')
    into actor_name
  from public.mw_profiles profile
  where profile.id::text = new.follower_id::text;

  if not exists (
    select 1 from public.mw_blocks block
    where (block.blocker_id::text = new.follower_id::text and block.blocked_id::text = new.following_id::text)
       or (block.blocker_id::text = new.following_id::text and block.blocked_id::text = new.follower_id::text)
  ) then
    insert into public.mw_follow_notifications (recipient_id, actor_id, actor_name)
    values (new.following_id::uuid, new.follower_id::uuid, coalesce(actor_name, 'MilkyWay'));
  end if;
  return new;
end;
$$;
revoke all on function public.mw_notify_new_follower() from public, anon, authenticated;

drop trigger if exists mw_follows_notify_recipient on public.mw_follows;
create trigger mw_follows_notify_recipient
  after insert on public.mw_follows
  for each row execute function public.mw_notify_new_follower();

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'mw_follow_notifications'
    ) then
    alter publication supabase_realtime add table public.mw_follow_notifications;
  end if;
end $$;

create or replace function public.mw_follow_push_relay()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  hook_secret text;
begin
  select decrypted_secret into hook_secret
  from vault.decrypted_secrets
  where name = 'FCM_WEBHOOK_SECRET'
  limit 1;

  if coalesce(hook_secret, '') = '' then
    raise warning 'MilkyWay follow push relay skipped: FCM_WEBHOOK_SECRET is not stored in Supabase Vault.';
    return new;
  end if;

  perform net.http_post(
    url := 'https://masiyatunda.com/api/fcm?action=event',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', hook_secret
    ),
    body := jsonb_build_object(
      'type', 'follow',
      'record', jsonb_build_object(
        'id', new.id,
        'recipient_id', new.recipient_id,
        'actor_id', new.actor_id,
        'actor_name', new.actor_name
      )
    )
  );
  return new;
exception when others then
  raise warning 'MilkyWay follow push relay request failed: %', sqlerrm;
  return new;
end;
$$;
revoke all on function public.mw_follow_push_relay() from public, anon, authenticated;

drop trigger if exists mw_follow_notifications_push on public.mw_follow_notifications;
create trigger mw_follow_notifications_push
  after insert on public.mw_follow_notifications
  for each row execute function public.mw_follow_push_relay();

commit;
notify pgrst, 'reload schema';
