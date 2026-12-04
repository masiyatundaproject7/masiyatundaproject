begin;

-- Profiles are created asynchronously for some auth providers. Missing profile rows use
-- the same default as a newly created profile instead of blocking every direct message.
create or replace function public.mw_dm_contact_allowed(sender uuid, receiver uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select sender = auth.uid()
    and sender <> receiver
    and not exists (
      select 1
      from public.mw_profiles profile
      where profile.id = sender
        and (
          coalesce((to_jsonb(profile)->>'is_banned')::boolean, false)
          or (
            to_jsonb(profile)->>'suspended_until' is not null
            and (to_jsonb(profile)->>'suspended_until')::timestamptz > now()
          )
        )
    )
    and coalesce((
      select to_jsonb(profile)->>'allow_messages'
      from public.mw_profiles profile
      where profile.id = receiver
    ), 'everyone') <> 'nobody'
    and (
      coalesce((
        select to_jsonb(profile)->>'allow_messages'
        from public.mw_profiles profile
        where profile.id = receiver
      ), 'everyone') = 'everyone'
      or (
        coalesce((
          select to_jsonb(profile)->>'allow_messages'
          from public.mw_profiles profile
          where profile.id = receiver
        ), 'everyone') = 'followers'
        and exists (
          select 1 from public.mw_follows follow
          where follow.follower_id = sender and follow.following_id = receiver
        )
      )
    )
    and not exists (
      select 1 from public.mw_blocks block
      where (block.blocker_id = sender and block.blocked_id = receiver)
        or (block.blocker_id = receiver and block.blocked_id = sender)
    );
$$;
revoke all on function public.mw_dm_contact_allowed(uuid, uuid) from public, anon;
grant execute on function public.mw_dm_contact_allowed(uuid, uuid) to authenticated;

drop policy if exists mw_messages_send on public.mw_messages;
create policy mw_messages_send on public.mw_messages for insert to authenticated
  with check (sender_id = auth.uid() and public.mw_dm_contact_allowed(sender_id, receiver_id));

-- These fields are queried and written by the advanced group-management RPCs.
alter table public.mw_dm_groups
  add column if not exists caption text not null default '',
  add column if not exists description text not null default '';

-- Keep call creation tied to the verified caller JWT; either participant can read/update a call.
alter table public.mw_dm_calls enable row level security;
drop policy if exists mw_dm_calls_read on public.mw_dm_calls;
create policy mw_dm_calls_read on public.mw_dm_calls
  for select to authenticated
  using (caller_id = auth.uid() or callee_id = auth.uid());
drop policy if exists mw_dm_calls_create on public.mw_dm_calls;
create policy mw_dm_calls_create on public.mw_dm_calls
  for insert to authenticated
  with check (caller_id = auth.uid() and callee_id <> auth.uid());
drop policy if exists mw_dm_calls_update on public.mw_dm_calls;
create policy mw_dm_calls_update on public.mw_dm_calls
  for update to authenticated
  using (caller_id = auth.uid() or callee_id = auth.uid())
  with check (caller_id = auth.uid() or callee_id = auth.uid());
grant select, insert on public.mw_dm_calls to authenticated;
revoke update on public.mw_dm_calls from authenticated;
grant update (status, answer, ended_at) on public.mw_dm_calls to authenticated;

commit;
notify pgrst, 'reload schema';
