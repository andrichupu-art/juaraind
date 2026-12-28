// Edge Function: email-cache-warm
// Menghangatkan tabel email_list_cache halaman 1 (page_size 10 — sama
// dengan MAIL_PAGE_SIZE frontend) untuk SEMUA akun email, per batch.
// Selain INBOX, folder khusus sidebar (Spam, Terkirim, Sampah, Draf,
// Arsip) ikut dihangatkan memakai SATU koneksi IMAP per akun, supaya
// klik folder mana pun di navbar samping langsung dijawab dari cache.
//
// Dipakai untuk penghangatan massal sekali jalan: poll-worker normal hanya
// memproses 12 akun per siklus sehingga dengan 223 akun, cache bersama baru
// terisi penuh setelah berjam-jam. Fungsi ini memproses satu batch per
// panggilan (default 25 akun, konkurensi 3 koneksi IMAP) dan mengembalikan
// offset batch berikutnya; pemanggil memanggilnya berulang sampai selesai.
//
// Batas runtime Supabase Edge Functions (plan gratis: CPU 50 ms, wall-clock
// 60 dtk, memori isolate 256 MB) membuat batch bodies_only yang berat mati
// dengan WORKER_RESOURCE_LIMIT (HTTP 546) di tengah jalan. Karena itu fungsi
// ini memasang deadline internal: pekerjaan berhenti bersih sebelum batas
// wall-clock tercapai dan mengembalikan next_offset untuk dilanjutkan
// pemanggil, alih-alih mati di tengah batch. Mode bodies juga dijalankan
// sekuensial (konkurensi 1) dengan batas jumlah pesan per akun supaya
// memori dan CPU per request tetap kecil.
//
// Body: { offset?: number, limit?: number, force?: boolean, folders_only?: boolean,
//         bodies_only?: boolean, include_bodies?: boolean, deadline_ms?: number,
//         bodies_per_account?: number }
//   offset  indeks awal dari daftar akun terurut (default 0)
//   limit   jumlah akun per panggilan (default 25, maks 50)
//   force   abaikan cache yang masih segar <10 menit (default false)
//   folders_only  hanya folder khusus (lewati INBOX yang sudah hangat)
//   deadline_ms  anggaran waktu internal per panggilan (default 45000, maks 55000)
//   bodies_per_account  maks pesan isi yang dihangatkan per akun (default 5, maks 10)
//
// Auth: admin (JWT admin) atau service_role — sama seperti email-poll-worker.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { ImapFlow } from 'npm:imapflow@1.0.98';
import { requireAdmin } from '../_shared/auth.ts';
import { isSentMailbox, isTrashMailbox, type MailboxInfo } from '../_shared/mailbox.ts';
import { buildMessageReadPayload } from '../_shared/email-message.ts';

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

// Deadline internal per panggilan. Wall-clock maksimum Edge Function pada
// plan gratis adalah 60 detik; berhenti lebih awal dan mengembalikan
// next_offset membuat batch yang terpotong aman dilanjutkan pemanggil,
// bukan mati dengan WORKER_RESOURCE_LIMIT (546) / timeout (504).
const DEFAULT_DEADLINE_MS = 45_000;
const MAX_DEADLINE_MS = 55_000;

function makeDeadline(deadlineMs: number) {
  const startedAt = Date.now();
  return {
    expired: () => Date.now() - startedAt >= deadlineMs,
    remainingMs: () => Math.max(0, deadlineMs - (Date.now() - startedAt)),
  };
}
type Deadline = ReturnType<typeof makeDeadline>;

function formatAddr(a?: { name?: string; address?: string }): string {
  if (!a) return '';
  if (a.name) return `${a.name} <${a.address || ''}>`;
  return a.address || '';
}

const PAGE_SIZE = 10;
const FRESH_MS = 10 * 60 * 1000;

function formatAddrList(list?: Array<{ name?: string; address?: string }>): string {
  if (!list?.length) return '';
  return list.map((a) => formatAddr(a)).filter(Boolean).join(', ');
}

// Folder khusus sidebar selain INBOX. Deteksi memakai specialUse dari
// server bila tersedia, fallback ke nama/path yang umum dipakai provider
// (selaras _shared/mailbox.ts dan label di email-imap).
function isSpecialFolder(mbox: MailboxInfo): boolean {
  if (mbox.path === 'INBOX') return false;
  if (isSentMailbox(mbox) || isTrashMailbox(mbox)) return true;
  const use = mbox.specialUse;
  if (use === '\\Junk' || use === '\\Drafts' || use === '\\Archive') return true;
  const name = (mbox.name || '').trim().toLowerCase();
  const segments = mbox.path.split(/[/.]/).map((s) => s.trim().toLowerCase());
  const known = ['spam', 'junk', 'draf', 'draft', 'drafts', 'arsip', 'archive'];
  return known.includes(name) || segments.some((s) => known.includes(s));
}

type WarmTarget = { path: string; special: boolean };

async function warmFolderPage(
  client: ImapFlow,
  accountId: string,
  folderPath: string,
  force = false,
): Promise<'warmed' | 'skipped_fresh'> {
  if (!force) {
    const { data: existing } = await admin
      .from('email_list_cache')
      .select('updated_at')
      .eq('account_id', accountId)
      .eq('folder', folderPath)
      .eq('page', 1)
      .eq('page_size', PAGE_SIZE)
      .maybeSingle();
    if (existing?.updated_at && Date.now() - new Date(existing.updated_at as string).getTime() < FRESH_MS) {
      return 'skipped_fresh';
    }
  }
  const status = await client.status(folderPath, { unseen: true, messages: true });
  const total = Number(status.messages) || 0;
  const messages: Array<Record<string, unknown>> = [];
  const lock = await client.getMailboxLock(folderPath);
  try {
    if (total > 0) {
      const to = total;
      const from = Math.max(1, to - PAGE_SIZE + 1);
      for await (const msg of client.fetch(`${from}:${to}`, { envelope: true, flags: true, uid: true })) {
        messages.push({
          uid: msg.uid,
          subject: msg.envelope?.subject || '',
          from: formatAddr(msg.envelope?.from?.[0]),
          to: formatAddrList(msg.envelope?.to),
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
    folder: folderPath,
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
  return 'warmed';
}

// Hangatkan cache ISI 10 pesan teratas INBOX untuk satu akun memakai koneksi
// yang sudah terbuka. Pesan yang sudah ada di email_message_cache dilewati,
// jadi menjalankan ini massal aman dan idempoten. Isi tidak menandai pesan
// terbaca (tidak ada messageFlagsAdd di sini).
//
// maxBodies membatasi jumlah pesan yang benar-benar diunduh per akun dan
// deadline menghentikan loop antar-pesan begitu anggaran waktu habis, supaya
// satu panggilan tidak melampaui batas wall-clock/CPU/memori isolate.
async function warmInboxBodies(
  client: ImapFlow,
  accountId: string,
  opts: { maxBodies: number; deadline: Deadline },
): Promise<{ warmed: number; skipped: number }> {
  const status = await client.status('INBOX', { messages: true });
  const total = Number(status.messages) || 0;
  if (total <= 0) return { warmed: 0, skipped: 0 };
  const lock = await client.getMailboxLock('INBOX');
  const uids: number[] = [];
  try {
    const to = total;
    const from = Math.max(1, to - PAGE_SIZE + 1);
    for await (const msg of client.fetch(`${from}:${to}`, { uid: true })) {
      uids.push(msg.uid);
    }
  } finally {
    lock.release();
  }
  if (!uids.length) return { warmed: 0, skipped: 0 };
  const { data: existingRows } = await admin
    .from('email_message_cache')
    .select('uid')
    .eq('account_id', accountId)
    .eq('folder', 'INBOX')
    .in('uid', uids);
  const already = new Set((existingRows || []).map((r) => Number(r.uid)));
  let warmed = 0;
  let skipped = 0;
  for (const uid of uids) {
    if (already.has(uid)) { skipped++; continue; }
    if (warmed >= opts.maxBodies) break;
    if (opts.deadline.expired()) break;
    try {
      const fetched = await client.fetchOne(String(uid), { envelope: true, bodyStructure: true }, { uid: true });
      if (!fetched?.bodyStructure) continue;
      const payload = await buildMessageReadPayload(client, uid, fetched);
      const { error } = await admin.from('email_message_cache').upsert({
        account_id: accountId,
        folder: 'INBOX',
        uid,
        payload,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'account_id,folder,uid' });
      if (error) throw new Error(error.message);
      warmed++;
    } catch (err) {
      console.warn('Gagal menghangatkan isi email:', accountId, uid, err instanceof Error ? err.message : String(err));
    }
  }
  return { warmed, skipped };
}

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
  let foldersOnly = false;
  let bodiesOnly = false;
  let includeBodies = false;
  let deadlineMs = DEFAULT_DEADLINE_MS;
  let bodiesPerAccount = 5;
  try {
    const body = await req.json().catch(() => ({}));
    if (Number.isInteger(Number(body?.offset)) && Number(body.offset) >= 0) offset = Number(body.offset);
    if (Number.isInteger(Number(body?.limit)) && Number(body.limit) >= 1) limit = Math.min(Number(body.limit), 50);
    force = body?.force === true;
    foldersOnly = body?.folders_only === true;
    bodiesOnly = body?.bodies_only === true;
    includeBodies = body?.include_bodies === true;
    if (Number.isFinite(Number(body?.deadline_ms)) && Number(body.deadline_ms) > 0) {
      deadlineMs = Math.min(Math.floor(Number(body.deadline_ms)), MAX_DEADLINE_MS);
    }
    if (Number.isInteger(Number(body?.bodies_per_account)) && Number(body.bodies_per_account) >= 1) {
      bodiesPerAccount = Math.min(Number(body.bodies_per_account), PAGE_SIZE);
    }
  } catch {
    // Body kosong: pakai default.
  }
  const deadline = makeDeadline(deadlineMs);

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
  let bodiesWarmed = 0;
  let bodiesSkipped = 0;
  let failed = 0;
  const failures: Array<{ email: string; error: string }> = [];
  // Akun yang benar-benar selesai diproses pada panggilan ini. Bila deadline
  // tercapai di tengah batch, next_offset menunjuk akun pertama yang belum
  // selesai supaya pemanggil dapat melanjutkan tanpa melewati akun mana pun
  // dan tanpa mengulang akun yang sudah hangat (upsert idempoten).
  let processedCount = 0;
  let deadlineHit = false;

  // Mode bodies (bodies_only / include_bodies) mengunduh isi pesan penuh:
  // jalankan sekuensial agar memori isolate dan CPU per request tetap kecil.
  // Mode daftar folder tetap memakai konkurensi 3 koneksi IMAP.
  const concurrency = (bodiesOnly || includeBodies) ? 1 : 3;
  await runLimited(batch, concurrency, async (acc) => {
    if (deadline.expired()) { deadlineHit = true; return; }
    const accountId = String(acc.id);
    let client: ImapFlow | null = null;
    try {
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

      // Mode bodies_only: hanya hangatkan cache ISI INBOX untuk batch ini.
      if (bodiesOnly) {
        try {
          const r = await warmInboxBodies(client, accountId, { maxBodies: bodiesPerAccount, deadline });
          bodiesWarmed += r.warmed;
          bodiesSkipped += r.skipped;
        } catch (bodyErr) {
          failures.push({
            email: `${String(acc.email)} [INBOX bodies]`,
            error: bodyErr instanceof Error ? bodyErr.message : String(bodyErr),
          });
          failed++;
        }
        return;
      }

      // Satu koneksi IMAP menghangatkan semua folder target akun ini:
      // INBOX (kecuali mode folders_only) + folder khusus sidebar.
      const targets: WarmTarget[] = foldersOnly ? [] : [{ path: 'INBOX', special: false }];
      try {
        const mailboxes = await client.list();
        for (const mbox of mailboxes as unknown as MailboxInfo[]) {
          if (isSpecialFolder(mbox)) targets.push({ path: mbox.path, special: true });
        }
      } catch {
        // Gagal mendaftar folder: tetap hangatkan INBOX saja.
      }

      for (const target of targets) {
        try {
          // force=true melewati pengecekan segar di warmFolderPage.
          const result = await warmFolderPage(client, accountId, target.path, force);
          if (result === 'warmed') warmed++;
          else skippedFresh++;
        } catch (folderErr) {
          // Satu folder gagal (mis. timeout) tidak menggagalkan folder lain.
          failures.push({
            email: `${String(acc.email)} [${target.path}]`,
            error: folderErr instanceof Error ? folderErr.message : String(folderErr),
          });
          failed++;
        }
      }
      if (includeBodies) {
        try {
          const r = await warmInboxBodies(client, accountId, { maxBodies: bodiesPerAccount, deadline });
          bodiesWarmed += r.warmed;
          bodiesSkipped += r.skipped;
        } catch (bodyErr) {
          failures.push({
            email: `${String(acc.email)} [INBOX bodies]`,
            error: bodyErr instanceof Error ? bodyErr.message : String(bodyErr),
          });
          failed++;
        }
      }
    } catch (err) {
      failed++;
      failures.push({
        email: String(acc.email),
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      processedCount++;
      if (client) {
        try {
          if (client.usable) await client.logout();
        } catch { /* noop */ }
        try { client.close(); } catch { /* noop */ }
      }
    }
  });

  // Dengan konkurensi 1 (mode bodies) processedCount adalah awalan batch yang
  // selesai berurutan; dengan konkurensi >1 akun yang terlewati karena
  // deadline berada di ekor antrean sehingga awalan yang selesai tetap aman
  // dipakai sebagai next_offset (akun lain diulang secara idempoten).
  const completedPrefix = Math.min(processedCount, batch.length);
  const nextOffset = offset + completedPrefix;
  const total = totalAccounts ?? 0;
  return jsonResponse({
    offset,
    processed: completedPrefix,
    requested: batch.length,
    folders_only: foldersOnly,
    bodies_only: bodiesOnly,
    warmed,
    skipped_fresh: skippedFresh,
    bodies_warmed: bodiesWarmed,
    bodies_skipped: bodiesSkipped,
    failed,
    failures: failures.slice(0, 10),
    total_accounts: totalAccounts ?? null,
    next_offset: nextOffset < total ? nextOffset : null,
    done: nextOffset >= total,
    deadline_hit: deadlineHit,
    deadline_ms: deadlineMs,
    bodies_per_account: bodiesPerAccount,
  });
});
