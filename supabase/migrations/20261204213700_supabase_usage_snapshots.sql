create table if not exists public.supabase_usage_snapshots (
  id bigint generated always as identity primary key,
  service_key text not null check (service_key in ('auth', 'realtime', 'rest', 'storage')),
  used bigint not null check (used >= 0),
  observed_at timestamptz not null default now()
);

create index if not exists supabase_usage_snapshots_service_time_idx
  on public.supabase_usage_snapshots (service_key, observed_at desc);

alter table public.supabase_usage_snapshots enable row level security;

revoke all on public.supabase_usage_snapshots from anon;
revoke all on public.supabase_usage_snapshots from authenticated;
grant select on public.supabase_usage_snapshots to authenticated;
grant all on public.supabase_usage_snapshots to service_role;

drop policy if exists "Admins can read Supabase usage snapshots" on public.supabase_usage_snapshots;
create policy "Admins can read Supabase usage snapshots"
  on public.supabase_usage_snapshots
  for select
  to authenticated
  using (
    coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
    or coalesce(auth.jwt() -> 'app_metadata' ->> 'user_role', '') = 'admin'
    or coalesce(auth.jwt() -> 'app_metadata' ->> 'is_admin', '') = 'true'
  );

create or replace function public.prune_supabase_usage_snapshots()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from public.supabase_usage_snapshots
  where observed_at < now() - interval '180 days'
     or id in (
       select id
       from public.supabase_usage_snapshots
       order by observed_at desc, id desc
       offset 2000
     );
  return null;
end;
$$;

revoke all on function public.prune_supabase_usage_snapshots() from public, anon, authenticated;

drop trigger if exists prune_supabase_usage_snapshots_after_insert on public.supabase_usage_snapshots;
create trigger prune_supabase_usage_snapshots_after_insert
  after insert on public.supabase_usage_snapshots
  for each statement
  execute function public.prune_supabase_usage_snapshots();
