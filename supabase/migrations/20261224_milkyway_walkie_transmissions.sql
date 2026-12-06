begin;

alter table public.mw_messages
  add column if not exists message_type text not null default 'text',
  add column if not exists media_url text not null default '',
  add column if not exists media_type text not null default '',
  add column if not exists media_metadata jsonb not null default '{}'::jsonb,
  add column if not exists duration integer not null default 0;

alter table public.mw_dm_group_messages
  add column if not exists message_type text not null default 'text',
  add column if not exists media_url text not null default '',
  add column if not exists media_type text not null default '',
  add column if not exists media_metadata jsonb not null default '{}'::jsonb,
  add column if not exists duration integer not null default 0;

update public.mw_messages
set message_type = coalesce(message_type, 'text'),
    media_url = coalesce(media_url, ''),
    media_type = coalesce(media_type, ''),
    media_metadata = coalesce(media_metadata, '{}'::jsonb),
    duration = greatest(coalesce(duration, 0), 0)
where message_type is null
   or media_url is null
   or media_type is null
   or media_metadata is null
   or duration is null
   or duration < 0;

update public.mw_dm_group_messages
set message_type = coalesce(message_type, 'text'),
    media_url = coalesce(media_url, ''),
    media_type = coalesce(media_type, ''),
    media_metadata = coalesce(media_metadata, '{}'::jsonb),
    duration = greatest(coalesce(duration, 0), 0)
where message_type is null
   or media_url is null
   or media_type is null
   or media_metadata is null
   or duration is null
   or duration < 0;

alter table public.mw_messages
  alter column message_type set default 'text',
  alter column message_type set not null,
  alter column media_url set default '',
  alter column media_url set not null,
  alter column media_type set default '',
  alter column media_type set not null,
  alter column media_metadata set default '{}'::jsonb,
  alter column media_metadata set not null,
  alter column duration set default 0,
  alter column duration set not null;

alter table public.mw_dm_group_messages
  alter column message_type set default 'text',
  alter column message_type set not null,
  alter column media_url set default '',
  alter column media_url set not null,
  alter column media_type set default '',
  alter column media_type set not null,
  alter column media_metadata set default '{}'::jsonb,
  alter column media_metadata set not null,
  alter column duration set default 0,
  alter column duration set not null;

create index if not exists mw_messages_walkie_history_idx
  on public.mw_messages (sender_id, receiver_id, created_at desc)
  where message_type = 'voice_note' and view_once = false;

create index if not exists mw_dm_group_messages_walkie_history_idx
  on public.mw_dm_group_messages (group_id, created_at desc)
  where message_type = 'voice_note';

do $$
begin
  if exists (
    select 1 from pg_publication
    where pubname = 'supabase_realtime'
  ) then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'mw_messages'
    ) then
      alter publication supabase_realtime add table public.mw_messages;
    end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'mw_dm_group_messages'
    ) then
      alter publication supabase_realtime add table public.mw_dm_group_messages;
    end if;
  end if;
end
$$;

commit;
notify pgrst, 'reload schema';
