create table if not exists public.email_unread_states (
  account_id uuid primary key references public.email_accounts(id) on delete cascade,
  unseen integer not null default 0,
  total integer not null default 0,
  checked_at timestamptz,
  last_error text,
  failures integer not null default 0
);

create table if not exists public.email_poll_queue (
  account_id uuid primary key references public.email_accounts(id) on delete cascade,
  next_run_at timestamptz not null default now(),
  priority integer not null default 0,
  failures integer not null default 0,
  last_error text,
  claimed_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists email_poll_queue_due_idx
  on public.email_poll_queue (next_run_at, priority desc);

create or replace function public.sync_email_poll_account()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    delete from public.email_poll_queue where account_id = old.id;
    delete from public.email_unread_states where account_id = old.id;
    return old;
  end if;

  insert into public.email_poll_queue (account_id, next_run_at, priority)
  values (new.id, now(), case when coalesce(new.watch_notif, false) then 10 else 0 end)
  on conflict (account_id) do update
  set priority = case when coalesce(excluded.priority, 0) > 0 then 10 else 0 end,
      next_run_at = case
        when coalesce(new.watch_notif, false) and public.email_poll_queue.priority = 0
          then least(public.email_poll_queue.next_run_at, now())
        else public.email_poll_queue.next_run_at
      end,
      updated_at = now();

  insert into public.email_unread_states (account_id)
  values (new.id)
  on conflict (account_id) do nothing;
  return new;
end;
$$;

create trigger email_accounts_poll_sync_insert
after insert or update of watch_notif on public.email_accounts
for each row execute function public.sync_email_poll_account();

create trigger email_accounts_poll_sync_delete
after delete on public.email_accounts
for each row execute function public.sync_email_poll_account();

insert into public.email_poll_queue (account_id, next_run_at, priority)
select id, now(), case when coalesce(watch_notif, false) then 10 else 0 end
from public.email_accounts
on conflict (account_id) do update
set priority = excluded.priority,
    updated_at = now();

insert into public.email_unread_states (account_id)
select id from public.email_accounts
on conflict (account_id) do nothing;

create or replace function public.claim_email_poll_accounts(p_limit integer default 4, p_force boolean default false)
returns setof jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  limit_count integer := greatest(1, least(coalesce(p_limit, 4), 20));
begin
  if coalesce(p_force, false) then
    update public.email_poll_queue
    set next_run_at = now(), claimed_at = null, updated_at = now();
  end if;

  return query
  with claimed as (
    update public.email_poll_queue q
    set claimed_at = now(),
        next_run_at = now() + interval '10 minutes',
        updated_at = now()
    where q.account_id in (
      select q2.account_id
      from public.email_poll_queue q2
      where q2.next_run_at <= now()
         or (q2.claimed_at is not null and q2.claimed_at < now() - interval '10 minutes')
      order by q2.priority desc, q2.next_run_at asc
      for update skip locked
      limit limit_count
    )
    returning q.account_id
  )
  select jsonb_build_object(
    'account_id', a.id,
    'email', a.email,
    'password_enc', a.password_enc,
    'imap_host', a.imap_host,
    'imap_port', a.imap_port,
    'watch_notif', coalesce(a.watch_notif, false),
    'failures', coalesce(q.failures, 0)
  )
  from claimed c
  join public.email_poll_queue q on q.account_id = c.account_id
  join public.email_accounts a on a.id = c.account_id;
end;
$$;

revoke execute on function public.claim_email_poll_accounts(integer, boolean) from public, anon, authenticated;
