-- Gabungkan penulisan hasil polling (email_unread_states + email_poll_queue)
-- menjadi SATU request RPC atomik per akun, menggantikan 2-3 request REST
-- terpisah di email-poll-worker. Tujuannya menurunkan volume log gateway
-- (edge_logs) pada free plan TANPA mengubah perilaku polling sama sekali:
-- interval, backoff kegagalan, dan masa segar cache tetap persis seperti
-- sebelumnya, hanya cara menulisnya yang digabung.
--
-- Semantik harus identik dengan kode lama:
--  * Sukses (p_success=true):
--      - email_unread_states: upsert hanya bila nilai berubah ATAU baris
--        belum ada (kode lama membaca dulu lalu upsert kondisional).
--      - email_poll_queue: next_run_at = now + interval akun
--        (watch_notif 60s, selain itu 300s), failures=0, last_error=null,
--        claimed_at=null.
--  * Gagal (p_success=false):
--      - email_unread_states: checked_at=now, last_error=pesan,
--        failures=p_failures (update; bila baris belum ada tidak dibuat —
--        sama seperti .update() lama yang no-op untuk baris hilang).
--      - email_poll_queue: next_run_at = now + delay backoff yang dihitung
--        worker (min(base * 2^failures, 600s)), failures=p_failures,
--        last_error=pesan, claimed_at=null.

create or replace function public.complete_email_poll(
  p_account_id uuid,
  p_success boolean,
  p_unseen integer default 0,
  p_total integer default 0,
  p_interval_seconds integer default 300,
  p_failures integer default 0,
  p_error text default null,
  p_delay_seconds integer default 300
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
begin
  if coalesce(p_success, false) then
    insert into public.email_unread_states (account_id, unseen, total, checked_at, last_error, failures)
    values (p_account_id, coalesce(p_unseen, 0), coalesce(p_total, 0), v_now, null, 0)
    on conflict (account_id) do update
      set unseen = excluded.unseen,
          total = excluded.total,
          checked_at = excluded.checked_at,
          last_error = null,
          failures = 0
      where public.email_unread_states.unseen is distinct from excluded.unseen
         or public.email_unread_states.total is distinct from excluded.total
         or public.email_unread_states.last_error is distinct from null
         or public.email_unread_states.failures is distinct from 0;

    update public.email_poll_queue
    set next_run_at = v_now + make_interval(secs => greatest(1, coalesce(p_interval_seconds, 300))),
        failures = 0,
        last_error = null,
        claimed_at = null,
        updated_at = v_now
    where account_id = p_account_id;
  else
    update public.email_unread_states
    set checked_at = v_now,
        last_error = p_error,
        failures = coalesce(p_failures, 0)
    where account_id = p_account_id;

    update public.email_poll_queue
    set next_run_at = v_now + make_interval(secs => greatest(1, coalesce(p_delay_seconds, 300))),
        failures = coalesce(p_failures, 0),
        last_error = p_error,
        claimed_at = null,
        updated_at = v_now
    where account_id = p_account_id;
  end if;
end;
$$;

revoke execute on function public.complete_email_poll(uuid, boolean, integer, integer, integer, integer, text, integer) from public, anon, authenticated;
grant execute on function public.complete_email_poll(uuid, boolean, integer, integer, integer, integer, text, integer) to service_role;
