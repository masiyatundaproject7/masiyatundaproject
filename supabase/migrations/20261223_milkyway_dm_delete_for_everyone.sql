-- Delete a direct message through an authenticated, ownership-checked RPC instead of relying on
-- PostgREST DELETE representation behavior and legacy nullable view_once values.
begin;

alter table public.mw_messages
  add column if not exists view_once boolean not null default false;

update public.mw_messages
set view_once = false
where view_once is null;

alter table public.mw_messages
  alter column view_once set default false,
  alter column view_once set not null;

drop policy if exists mw_messages_delete_sender on public.mw_messages;
create policy mw_messages_delete_sender on public.mw_messages
  for delete to authenticated
  using (sender_id = auth.uid() and coalesce(view_once, false) = false);

grant delete on public.mw_messages to authenticated;

create or replace function public.mw_message_delete_for_everyone(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := auth.uid();
  deleted_id uuid;
begin
  if me is null then
    raise exception 'Sign in first.' using errcode = '28000';
  end if;
  if p_id is null then
    raise exception 'Invalid message ID.' using errcode = '22023';
  end if;

  delete from public.mw_messages as message
  where message.id = p_id
    and message.sender_id = me
    and coalesce(message.view_once, false) = false
  returning message.id into deleted_id;

  if deleted_id is not null then
    return true;
  end if;

  if exists (
    select 1
    from public.mw_messages as message
    where message.id = p_id
      and message.sender_id = me
      and coalesce(message.view_once, false)
  ) then
    raise exception 'View-once messages cannot be deleted for everyone.' using errcode = '42501';
  end if;

  raise exception 'Message not found or not yours to delete.' using errcode = 'P0002';
end
$$;

revoke all on function public.mw_message_delete_for_everyone(uuid) from public, anon;
grant execute on function public.mw_message_delete_for_everyone(uuid) to authenticated;

commit;
notify pgrst, 'reload schema';
