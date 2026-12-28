-- Cache daftar email bersama di server (dibaca/ditulis HANYA oleh Edge
-- Functions lewat service_role; tidak ada akses anon/authenticated).
-- Tujuannya: pembukaan daftar email pertama di browser/device mana pun
-- instan (jawaban dari tabel ini), sementara email-poll-worker terus
-- menyegarkannya di latar belakang. Satu baris per akun+folder+halaman.
-- Payload mengikuti persis bentuk respons action 'list' email-imap.
create table if not exists public.email_list_cache (
  account_id uuid not null references public.email_accounts(id) on delete cascade,
  folder text not null,
  page integer not null,
  page_size integer not null,
  payload jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (account_id, folder, page, page_size)
);

alter table public.email_list_cache enable row level security;

revoke all on table public.email_list_cache from public, anon, authenticated;
grant all on table public.email_list_cache to service_role;
