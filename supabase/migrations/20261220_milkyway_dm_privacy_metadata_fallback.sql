begin;

-- The account API mirrors message preferences into Auth metadata when preference RPCs
-- are unavailable. Use that saved choice before the profile default so the UI and RLS agree.
create or replace function public.mw_dm_contact_allowed(sender uuid, receiver uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  with receiver_rule as (
    select case
      when to_regprocedure('public.mw_get_preferences()') is null then coalesce(
        (
          select account.raw_user_meta_data #>> '{mw_preferences,allowMessages}'
          from auth.users account
          where account.id = receiver
            and account.raw_user_meta_data #>> '{mw_preferences,allowMessages}' in ('everyone', 'followers', 'nobody')
        ),
        (
          select to_jsonb(profile)->>'allow_messages'
          from public.mw_profiles profile
          where profile.id = receiver
        ),
        'everyone'
      )
      else coalesce(
        (
          select to_jsonb(profile)->>'allow_messages'
          from public.mw_profiles profile
          where profile.id = receiver
        ),
        'everyone'
      )
    end as allow_messages
  )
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
    and (
      receiver_rule.allow_messages = 'everyone'
      or (
        receiver_rule.allow_messages = 'followers'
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
    )
  from receiver_rule;
$$;
revoke all on function public.mw_dm_contact_allowed(uuid, uuid) from public, anon;
grant execute on function public.mw_dm_contact_allowed(uuid, uuid) to authenticated;

drop policy if exists mw_messages_send on public.mw_messages;
create policy mw_messages_send on public.mw_messages for insert to authenticated
  with check (sender_id = auth.uid() and public.mw_dm_contact_allowed(sender_id, receiver_id));

commit;
notify pgrst, 'reload schema';
