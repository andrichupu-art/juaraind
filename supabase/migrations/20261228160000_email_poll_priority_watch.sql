-- Perbaikan keterlambatan deteksi email masuk (2026-12-28):
-- Semua akun watch_notif dan non-watch sama-sama berpriority 20, sehingga
-- claim murni mengikuti next_run_at tertua dan akun watch ikut tenggelam di
-- backlog (49 akun watch berbaur dengan 174 akun lain). Naikkan akun watch
-- ke priority 30 dan buat claim mengurutkan watch_notif lebih dulu, agar
-- siklus berikutnya selalu memproses akun yang memang dipantau notifikasinya.

update public.email_poll_queue q
set priority = 30,
    updated_at = now()
from public.email_accounts a
where a.id = q.account_id
  and coalesce(a.watch_notif, false);

create or replace function public.claim_email_poll_accounts(p_limit integer default 4, p_force boolean default false)
returns setof jsonb
language plpgsql
security definer
set search_path to 'public'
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
      join public.email_accounts a2 on a2.id = q2.account_id
      where q2.next_run_at <= now()
         or (q2.claimed_at is not null and q2.claimed_at < now() - interval '10 minutes')
      order by coalesce(a2.watch_notif, false) desc, q2.priority desc, q2.next_run_at asc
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
