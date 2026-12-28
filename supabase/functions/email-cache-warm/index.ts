// Edge Function: email-cache-warm
// Menghangatkan tabel email_list_cache (INBOX halaman 1, page_size 10 —
// sama dengan MAIL_PAGE_SIZE frontend) untuk SEMUA akun email, per batch.
//
// Dipakai untuk penghangatan massal sekali jalan: poll-worker normal hanya
// memproses 12 akun per siklus sehingga dengan 223 akun, cache bersama baru
// terisi penuh setelah berjam-jam. Fungsi ini memproses satu batch per
// panggilan (default 25 akun, konkurensi 3 koneksi IMAP) dan mengembalikan
// offset batch berikutnya; pemanggil memanggilnya berulang sampai selesai.
//
// Body: { offset?: number, limit?: number, force?: boolean }
//   offset  indeks awal dari daftar akun terurut (default 0)
//   limit   jumlah akun per panggilan (default 25, maks 50)
//   force   abaikan cache yang masih segar <10 menit (default false)
//
// Auth: admin (JWT admin) atau service_role — sama seperti email-poll-worker.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { ImapFlow } from 'npm:imapflow@1.0.98';
import { requireAdmin } from '../_shared/auth.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

async function decryptPassword(encoded: string): Promise<string> {
  const raw = Deno.env.get('EMAIL_ENC_KEY');
  if (!raw) throw new Error('EMAIL_ENC_KEY belum diset.');
  const keyBytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  if (keyBytes.length !== 32) throw new Error('EMAIL_ENC_KEY harus 32 byte.');
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  const combined = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  const iv = combined.slice(0, 12);
  const cipher = combined.slice(12);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return new TextDecoder().decode(plain);
}

const admin = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

async function runLimited<T>(items: T[], limit: number, worker: (item: T) => Promise<void>) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function formatAddr(a?: { name?: string; address?: string }): string {
  if (!a) return '';
  if (a.name) return `${a.name} <${a.address || ''}>`;
  return a.address || '';
}

const PAGE_SIZE = 10;
const FRESH_MS = 10 * 60 * 1000;

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method tidak didukung.' }, 405);

  const authHeader = req.headers.get('authorization') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  let authorizedByServiceRole = Boolean(serviceRoleKey && authHeader === `Bearer ${serviceRoleKey}`);
  if (!authorizedByServiceRole) {
    // Terima JWT legacy service_role (klaim role=service_role). Gateway
    // Supabase sudah memverifikasi tanda tangan JWT (verify_jwt=true)
    // sebelum request mencapai fungsi ini.
    try {
      const token = authHeader.replace(/^Bearer\s+/i, '');
      const payloadPart = token.split('.')[1] || '';
      const normalized = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
      const payload = JSON.parse(atob(padded));
      if (payload?.role === 'service_role') authorizedByServiceRole = true;
    } catch { /* bukan JWT service_role */ }
  }
  if (!authorizedByServiceRole) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
  }

  let offset = 0;
  let limit = 25;
  let force = false;
  try {
    const body = await req.json().catch(() => ({}));
    if (Number.isInteger(Number(body?.offset)) && Number(body.offset) >= 0) offset = Number(body.offset);
    if (Number.isInteger(Number(body?.limit)) && Number(body.limit) >= 1) limit = Math.min(Number(body.limit), 50);
    force = body?.force === true;
  } catch {
    // Body kosong: pakai default.
  }

  const { data: accounts, error: accountsError } = await admin
    .from('email_accounts')
    .select('id, email, password_enc, imap_host, imap_port')
    .order('email', { ascending: true })
    .range(offset, offset + limit - 1);
  if (accountsError) return jsonResponse({ error: accountsError.message }, 500);

  const { count: totalAccounts, error: countError } = await admin
    .from('email_accounts')
    .select('id', { count: 'exact', head: true });
  if (countError) return jsonResponse({ error: countError.message }, 500);

  const batch = accounts || [];
  let warmed = 0;
  let skippedFresh = 0;
  let failed = 0;
  const failures: Array<{ email: string; error: string }> = [];

  await runLimited(batch, 3, async (acc) => {
    const accountId = String(acc.id);
    let client: ImapFlow | null = null;
    try {
      if (!force) {
        const { data: existing } = await admin
          .from('email_list_cache')
          .select('updated_at')
          .eq('account_id', accountId)
          .eq('folder', 'INBOX')
          .eq('page', 1)
          .eq('page_size', PAGE_SIZE)
          .maybeSingle();
        if (existing?.updated_at && Date.now() - new Date(existing.updated_at as string).getTime() < FRESH_MS) {
          skippedFresh++;
          return;
        }
      }

      const password = await decryptPassword(String(acc.password_enc));
      client = new ImapFlow({
        host: String(acc.imap_host || 'toscana.id.rapidplex.com'),
        port: Number(acc.imap_port) || 993,
        secure: true,
        auth: { user: String(acc.email), pass: password },
        logger: false,
        // Selaras email-imap/email-poll-worker: server IMAP terukur lambat
        // (TLS 3-8,5s, greeting s.d. 5,6s, sebagian timeout).
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 30000,
      });
      client.on('error', () => {});
      await client.connect();
      const status = await client.status('INBOX', { unseen: true, messages: true });
      const total = Number(status.messages) || 0;

      const messages: Array<Record<string, unknown>> = [];
      const lock = await client.getMailboxLock('INBOX');
      try {
        if (total > 0) {
          const to = total;
          const from = Math.max(1, to - PAGE_SIZE + 1);
          for await (const msg of client.fetch(`${from}:${to}`, { envelope: true, flags: true, uid: true })) {
            messages.push({
              uid: msg.uid,
              subject: msg.envelope?.subject || '',
              from: formatAddr(msg.envelope?.from?.[0]),
              to: formatAddr(msg.envelope?.to?.[0]),
              date: msg.envelope?.date || null,
              seen: msg.flags?.has?.('\\Seen') || false,
            });
          }
        }
      } finally {
        lock.release();
      }
      messages.sort((a, b) => new Date(b.date as string).getTime() - new Date(a.date as string).getTime());

      const { error: upsertError } = await admin.from('email_list_cache').upsert({
        account_id: accountId,
        folder: 'INBOX',
        page: 1,
        page_size: PAGE_SIZE,
        payload: {
          messages,
          total,
          page: 1,
          page_size: PAGE_SIZE,
          total_pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
        },
        updated_at: new Date().toISOString(),
      }, { onConflict: 'account_id,folder,page,page_size' });
      if (upsertError) throw new Error(upsertError.message);
      warmed++;
    } catch (err) {
      failed++;
      failures.push({
        email: String(acc.email),
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (client) {
        try {
          if (client.usable) await client.logout();
        } catch { /* noop */ }
        try { client.close(); } catch { /* noop */ }
      }
    }
  });

  const nextOffset = offset + batch.length;
  return jsonResponse({
    offset,
    processed: batch.length,
    warmed,
    skipped_fresh: skippedFresh,
    failed,
    failures: failures.slice(0, 10),
    total_accounts: totalAccounts ?? null,
    next_offset: nextOffset < (totalAccounts ?? 0) ? nextOffset : null,
    done: nextOffset >= (totalAccounts ?? 0),
  });
});
