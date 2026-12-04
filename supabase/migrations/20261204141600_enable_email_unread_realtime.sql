alter table public.email_unread_states enable row level security;

grant select on public.email_unread_states to authenticated;
revoke all on public.email_unread_states from anon;

drop policy if exists "Admins can read email unread states" on public.email_unread_states;
create policy "Admins can read email unread states"
  on public.email_unread_states
  for select
  to authenticated
  using (
    coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin'
    or coalesce(auth.jwt() -> 'app_metadata' ->> 'user_role', '') = 'admin'
    or coalesce(auth.jwt() -> 'app_metadata' ->> 'is_admin', '') = 'true'
  );

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'email_unread_states'
  ) then
    alter publication supabase_realtime add table public.email_unread_states;
  end if;
end;
$$;
