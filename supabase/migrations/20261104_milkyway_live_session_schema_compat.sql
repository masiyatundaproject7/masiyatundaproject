begin;

alter table if exists public.mw_video_live_sessions add column if not exists host_name text;
alter table if exists public.mw_video_live_sessions add column if not exists is_live boolean;

do $$
begin
  if to_regclass('public.mw_video_live_sessions') is not null then
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'mw_video_live_sessions' and column_name = 'status'
    ) then
      execute 'update public.mw_video_live_sessions set is_live = (lower(status::text) = ''live'')';
    end if;
    update public.mw_video_live_sessions set is_live = false where is_live is null;
    alter table public.mw_video_live_sessions alter column is_live set default false;
    alter table public.mw_video_live_sessions alter column is_live set not null;
  end if;
end
$$;

notify pgrst, 'reload schema';

commit;
