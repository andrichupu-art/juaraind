// Edge Function: email-imap
// Membaca inbox cPanel lewat IMAP (toscana.id.rapidplex.com:993) untuk akun yang dipilih.
//
// body: { action: 'folders', account_id }
// body: { action: 'list',    account_id, folder?, page?, page_size?, query? }
// body: { action: 'read',    account_id, folder?, uid }
// body: { action: 'attachment', account_id, folder?, uid, part }
// body: { action: 'unseen',  account_id, folder? }
// body: { action: 'delete',  account_id, folder?, uid }

import { createClient } from 'npm:@supabase/supabase-js@2';
import { ImapFlow } from 'npm:imapflow@1.0.98';
import { Buffer } from 'node:buffer';
import { requireAdmin } from '../_shared/auth.ts';
import {
  buildMessageReadPayload,
  getMessageParts,
  isWithinAttachmentLimits,
  MAX_ATTACHMENT_BYTES,
  MAX_EMAIL_BODY_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  partFilename,
  type MessageStructure,
} from '../_shared/email-message.ts';
import { findTrashMailbox, isSentMailbox, isTrashMailbox, type MailboxInfo } from '../_shared/mailbox.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, accept',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

async function getKey(): Promise<CryptoKey> {
  const raw = Deno.env.get('EMAIL_ENC_KEY');
  if (!raw) throw new Error('EMAIL_ENC_KEY belum diset di Supabase Secrets.');
  const keyBytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  if (keyBytes.length !== 32) throw new Error('EMAIL_ENC_KEY harus 32 byte.');
  return crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function decryptPassword(encoded: string): Promise<string> {
  const key = await getKey();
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

async function getAccount(account_id: string) {
  const { data, error } = await admin
    .from('email_accounts')
    .select('id, email, password_enc, imap_host, imap_port')
    .eq('id', account_id)
    .single();
  if (error || !data) throw new Error('Akun email tidak ditemukan.');
  const password = await decryptPassword(data.password_enc);
  return { ...data, password };
}

async function openClient(acc: { email: string; password: string; imap_host: string; imap_port: number }) {
  const client = new ImapFlow({
    host: acc.imap_host || 'toscana.id.rapidplex.com',
    port: acc.imap_port || 993,
    secure: true,
    auth: { user: acc.email, pass: acc.password },
    logger: false,
    // Diukur langsung ke toscana.id.rapidplex.com:993 pada 2026-12-28:
    // handshake TLS 3-8,5 detik, greeting sampai 5,6 detik, dan satu
    // percobaan timeout di 15 detik. Timeout 5 detik versi sebelumnya
    // justru akan MEMATAHKAN koneksi yang sehat-tapi-lambat itu di tengah
    // handshake. Nilai sekarang memberi ruang untuk server lambat tersebut
    // sambil tetap membatasi kegagalan total: connection/greeting 15 detik,
    // socket 30 detik (FETCH daftar di mailbox besar butuh lebih lama).
    // Retry sekali di openClientWithRetry hanya untuk kegagalan koneksi
    // awal; frontend menutupi jeda ini dengan cache persisten + prefetch.
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
  // Tanpa listener 'error', EventEmitter bisa melempar uncaught error saat
  // koneksi diputus server dan menjatuhkan seluruh isolate.
  client.on('error', () => {});
  client.on('close', () => {
    for (const [id, entry] of connectionPool) {
      if (entry.client === client) connectionPool.delete(id);
    }
  });
  await client.connect();
  return client;
}

// Percobaan ulang koneksi khusus untuk kegagalan koneksi sesaat: server mail
// (toscana.id.rapidplex.com) tercatat sering menolak koneksi baru dengan
// ECONNREFUSED / timeout selama beberapa detik saat sibuk, lalu menerima lagi.
// Versi sebelumnya hanya mencoba dua kali berurutan tanpa jeda, sehingga
// penolakan singkat langsung menggagalkan aksi user — terutama hapus email,
// yang selalu butuh koneksi IMAP langsung dan tidak punya jalur cache.
// Sekarang: maks 3 percobaan dengan jeda 1 dtk lalu 2,5 dtk, dan hanya untuk
// error koneksi yang memang sesaat (bukan salah kredensial/format, yang
// percobaan ulangnya sia-sia dan hanya memperlambat respons).
async function openClientWithRetry(acc: { email: string; password: string; imap_host: string; imap_port: number }) {
  const RETRYABLE_CODES = new Set([
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
    'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'GREEETING_TIMEOUT',
  ]);
  const isRetryableConnectError = (err: unknown): boolean => {
    const e = err as { code?: string; message?: string } | null;
    if (e?.code && RETRYABLE_CODES.has(e.code)) return true;
    const m = e?.message || String(err || '');
    return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|Failed to established connection|Failed to receive greeting/i.test(m);
  };
  let lastError: unknown;
  // Jeda diperpanjang (1,5 dtk / 4 dtk / 9 dtk, total 4 percobaan): pada
  // 2026-12-28 pukul 16:20-16:31 WIB server mail menolak koneksi baru
  // (ECONNREFUSED) 44-95x per menit selama belasan menit karena dibanjiri,
  // sehingga jendela retry lama (3 percobaan dalam ~3,5 dtk) selalu habis
  // sebelum server mau menerima lagi. Jendela ~15 detik memberi peluang
  // jauh lebih besar untuk aksi user (terutama hapus) tetap berhasil.
  const RETRY_DELAYS_MS = [1500, 4000, 9000];
  for (let attempt = 1; attempt <= RETRY_DELAYS_MS.length + 1; attempt++) {
    try {
      return await openClient(acc);
    } catch (err) {
      lastError = err;
      if (attempt > RETRY_DELAYS_MS.length || !isRetryableConnectError(err)) throw err;
      const delayMs = RETRY_DELAYS_MS[attempt - 1];
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`email-imap: koneksi IMAP ke ${acc.email} gagal (percobaan ${attempt}/${RETRY_DELAYS_MS.length + 1}): ${msg} — tunggu ${delayMs} ms lalu coba lagi`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

// Koneksi IMAP yang masih terbuka disimpan per akun supaya tidak perlu login
// ulang di setiap request. Batasnya wajib ada: tanpa eviction, isolate yang
// hidup lama bisa menahan puluhan/ratusan koneksi ke server mail dan memicu
// limit koneksi ("Unexpected close"/503). Entri dibuang saat idle, saat
// koneksinya mati, atau saat jumlahnya melewati batas (yang paling lama dulu).
type PooledConnection = { client: ImapFlow; lastUsed: number };
const connectionPool = new Map<string, PooledConnection>();
const connectionPoolPending = new Map<string, Promise<ImapFlow>>();
// Idle pool diperpanjang 2 -> 5 menit: admin biasanya berpindah-pindah akun
// dalam rentang itu, dan koneksi yang masih hidup jauh lebih cepat daripada
// cold-connect. Server mail tetap melepas slot lewat LOGOUT saat eviction.
const POOL_IDLE_MS = 5 * 60 * 1000;
const POOL_MAX_ENTRIES = 32;
const POOL_EVICT_MIN_IDLE_MS = 60 * 1000;
// Batas usia cache daftar untuk akun watch_notif: di atas TTL ini, list untuk
// akun watch MEMICU refresh latar yang agresif (bukan menyajikan cache basi
// apa adanya). Daftar tetap langsung dikembalikan dari cache agar layar
// tidak kosong menunggu IMAP — email baru tetap masuk lewat refresh latar
// itu dan siklus poll worker, tanpa membuat pembukaan daftar menunggu
// handshake IMAP yang lambat (terukur 62-129 dtk sampai 546/500 pada
// 2026-12-28 saat jalur langsung dipakai untuk akun watch).
const LIST_CACHE_TTL_WATCH_MS = 45_000;

function closePooledConnection(account_id: string, entry: PooledConnection) {
  if (connectionPool.get(account_id) === entry) connectionPool.delete(account_id);
  const client = entry.client;
  try {
    if (client.usable) {
      // LOGOUT lebih sopan daripada memutus socket: server mail langsung
      // melepas slot koneksi akun tersebut. Kalau gagal, tutup paksa.
      client.logout().catch(() => { try { client.close(); } catch { /* noop */ } });
    } else {
      client.close();
    }
  } catch {
    try { client.close(); } catch { /* noop */ }
  }
}

function sweepConnectionPool() {
  const now = Date.now();
  for (const [id, entry] of connectionPool) {
    if (!entry.client.usable || now - entry.lastUsed > POOL_IDLE_MS) {
      closePooledConnection(id, entry);
    }
  }
  if (connectionPool.size <= POOL_MAX_ENTRIES) return;
  const evictable = [...connectionPool.entries()]
    .filter(([, entry]) => now - entry.lastUsed >= POOL_EVICT_MIN_IDLE_MS)
    .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  for (const [id, entry] of evictable) {
    if (connectionPool.size <= POOL_MAX_ENTRIES) break;
    closePooledConnection(id, entry);
  }
}

async function getPooledClient(account_id: string, acc: { email: string; password: string; imap_host: string; imap_port: number }) {
  sweepConnectionPool();
  const cached = connectionPool.get(account_id);
  if (cached) {
    if (cached.client.usable) {
      cached.lastUsed = Date.now();
      return cached.client;
    }
    closePooledConnection(account_id, cached);
  }
  let pending = connectionPoolPending.get(account_id);
  if (!pending) {
    pending = openClientWithRetry(acc);
    connectionPoolPending.set(account_id, pending);
  }
  try {
    const client = await pending;
    if (connectionPoolPending.get(account_id) === pending) {
      connectionPool.set(account_id, { client, lastUsed: Date.now() });
      connectionPoolPending.delete(account_id);
    }
    return client;
  } catch (err) {
    if (connectionPoolPending.get(account_id) === pending) connectionPoolPending.delete(account_id);
    throw err;
  }
}

// Segarkan cache daftar di latar belakang. Fungsi ini MANDIRI: membuka
// koneksi IMAP-nya sendiri lewat pool (bukan memakai klien milik request
// yang sedang berjalan), sehingga aman dipanggil dari waitUntil setelah
// respons cache dikirim. Kegagalan apa pun hanya dicatat — cache lama tetap
// berlaku dan akan dicoba segarkan lagi pada request berikutnya.
async function refreshListCacheInBackground(account_id: string, folder: string, requestedPage: number, pageSize: number) {
  try {
    const acc = await getAccount(account_id);
    const bgClient = await getPooledClient(account_id, acc);
    const lock = await bgClient.getMailboxLock(folder);
    try {
      const mailboxTotal = bgClient.mailbox && 'exists' in bgClient.mailbox ? bgClient.mailbox.exists : 0;
      const totalPages = Math.max(1, Math.ceil(mailboxTotal / pageSize));
      const page = Math.min(Math.max(1, requestedPage), totalPages);
      const fresh: Array<Record<string, unknown>> = [];
      if (mailboxTotal > 0) {
        const to = mailboxTotal - (page - 1) * pageSize;
        const from = Math.max(1, to - pageSize + 1);
        for await (const msg of bgClient.fetch(`${from}:${to}`, { envelope: true, flags: true, uid: true })) {
          fresh.push({
            uid: msg.uid,
            subject: msg.envelope?.subject || '',
            from: formatAddr(msg.envelope?.from?.[0]),
            to: formatAddrList(msg.envelope?.to),
            date: msg.envelope?.date || null,
            seen: msg.flags?.has?.('\\Seen') || false,
          });
        }
      }
      fresh.sort((a, b) => new Date(b.date as string).getTime() - new Date(a.date as string).getTime());
      const { error } = await admin.from('email_list_cache').upsert({
        account_id,
        folder,
        page,
        page_size: pageSize,
        payload: { messages: fresh, total: mailboxTotal, page, page_size: pageSize, total_pages: totalPages },
        updated_at: new Date().toISOString(),
      }, { onConflict: 'account_id,folder,page,page_size' });
      if (error) console.warn('email-imap: upsert cache daftar gagal:', error.message);
    } finally {
      lock.release();
    }
  } catch (err) {
    console.warn('email-imap: gagal menyegarkan cache daftar di latar:', err instanceof Error ? err.message : String(err));
  }
}

function scheduleListCacheRefresh(account_id: string, folder: string, requestedPage: number, pageSize: number) {
  const promise = refreshListCacheInBackground(account_id, folder, requestedPage, pageSize);
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(promise);
}

// Pengaman refresh latar: sebelumnya SETIAP request list yang kena cache
// langsung menjadwalkan refresh IMAP baru, tanpa jeda dan tanpa penggabungan.
// Karena frontend memanggil list berulang (prefetch semua akun, polling,
// revalidasi), satu akun bisa membuka koneksi IMAP baru berkali-kali per
// menit — dan pada 2026-12-28 sore tercatat 44-95 kegagalan koneksi per
// menit yang sebagian besar berasal dari refresh latar yang menumpuk ini,
// membanjiri server mail yang sama yang dibutuhkan aksi user (hapus/baca).
// Sekarang: satu refresh per akun+folder dalam satu waktu (digabung), dan
// jeda minimum 45 detik antar-refresh untuk kunci yang sama.
const LIST_REFRESH_INFLIGHT = new Set<string>();
const LIST_REFRESH_LAST_START = new Map<string, number>();
const LIST_REFRESH_MIN_INTERVAL_MS = 45_000;
function scheduleListCacheRefreshCoalesced(account_id: string, folder: string, requestedPage: number, pageSize: number) {
  const key = account_id + '|' + folder + '|' + requestedPage + '|' + pageSize;
  if (LIST_REFRESH_INFLIGHT.has(key)) return;
  const now = Date.now();
  const last = LIST_REFRESH_LAST_START.get(key);
  if (last !== undefined && now - last < LIST_REFRESH_MIN_INTERVAL_MS) return;
  LIST_REFRESH_LAST_START.set(key, now);
  LIST_REFRESH_INFLIGHT.add(key);
  const promise = refreshListCacheInBackground(account_id, folder, requestedPage, pageSize)
    .finally(() => { LIST_REFRESH_INFLIGHT.delete(key); });
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(promise);
}

// Jalur cepat cache isi pesan: payload action 'read' yang sudah dihangatkan
// poll worker (atau baca langsung sebelumnya) disimpan di
// email_message_cache. Hit di sini berarti membuka isi email cukup membaca
// satu baris DB (milidetik) — tidak menunggu handshake IMAP yang lambat.
// Isi pesan immutable per UID dalam folder, jadi cache tidak pernah basi
// selama UID masih menunjuk pesan yang sama; penghapusan folder dibersihkan
// lewat invalidasi di action delete.
async function getCachedMessage(account_id: string, folder: string, uid: number) {
  const { data, error } = await admin
    .from('email_message_cache')
    .select('payload')
    .eq('account_id', account_id)
    .eq('folder', folder)
    .eq('uid', uid)
    .maybeSingle();
  if (error) {
    console.warn('email-imap: baca email_message_cache gagal, lanjut ke IMAP:', error.message);
    return null;
  }
  return (data?.payload ?? null) as Record<string, unknown> | null;
}

async function putCachedMessage(account_id: string, folder: string, uid: number, payload: Record<string, unknown>) {
  const { error } = await admin.from('email_message_cache').upsert({
    account_id,
    folder,
    uid,
    payload,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'account_id,folder,uid' });
  if (error) console.warn('email-imap: tulis email_message_cache gagal:', error.message);
}

// Tandai \Seen di latar setelah cache hit: respons tidak menunggu IMAP,
// tetapi status terbaca di server tetap ter-update untuk kunjungan berikut.
// Kegagalan hanya dicatat — pesan tetap bisa dibuka dari cache.
async function markSeenInBackground(account_id: string, folder: string, uid: number) {
  try {
    const acc = await getAccount(account_id);
    const bgClient = await getPooledClient(account_id, acc);
    const lock = await bgClient.getMailboxLock(folder);
    try {
      await bgClient.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
    } finally {
      lock.release();
    }
  } catch (err) {
    console.warn('email-imap: tandai \\Seen di latar gagal:', err instanceof Error ? err.message : String(err));
  }
}

function scheduleBackground(promise: Promise<unknown>) {
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(promise);
}

// Pengaman yang sama untuk penandaan \Seen di latar: satu penandaan per
// akun+folder+uid dalam satu waktu, supaya klik berulang pada pesan yang
// sama tidak membuka koneksi IMAP berkali-kali.
const SEEN_INFLIGHT = new Set<string>();
function scheduleMarkSeenCoalesced(account_id: string, folder: string, uid: number) {
  const key = account_id + '|' + folder + '|' + uid;
  if (SEEN_INFLIGHT.has(key)) return;
  SEEN_INFLIGHT.add(key);
  const promise = markSeenInBackground(account_id, folder, uid)
    .finally(() => { SEEN_INFLIGHT.delete(key); });
  scheduleBackground(promise);
}

function specialUseLabel(mbox: { path: string; name?: string; specialUse?: string }) {
  const use = mbox.specialUse;
  if (isSentMailbox(mbox)) return 'Terkirim';
  if (use === '\\Trash') return 'Sampah';
  if (use === '\\Drafts') return 'Draf';
  if (use === '\\Junk') return 'Spam';
  if (use === '\\Archive') return 'Arsip';
  if (mbox.path === 'INBOX') return 'Kotak Masuk';
  return mbox.name || mbox.path;
}

function formatAddr(a?: { name?: string; address?: string }) {
  if (!a) return '';
  return a.name ? `${a.name} <${a.address}>` : (a.address || '');
}

// FIX: format daftar alamat (array) jadi string, dipakai untuk field To
function formatAddrList(list?: Array<{ name?: string; address?: string }>) {
  if (!list || list.length === 0) return '';
  return list.map(formatAddr).filter(Boolean).join(', ');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

// Isi email didecode sesuai charset yang dideklarasikan pengirim (mis. iso-8859-1,
// windows-1252). Sebelumnya selalu UTF-8 sehingga email non-UTF-8 tampil rusak.
// Charset tidak dikenal -> kembali ke UTF-8.
function decodeBodyText(buffer: ArrayBuffer, charset?: string): string {
  const label = (charset || 'utf-8').trim().toLowerCase();
  try {
    return new TextDecoder(label).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

function guessImageMime(filename?: string): string | null {
  const ext = (filename || '').split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'svg': return 'image/svg+xml';
    case 'png': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'bmp': return 'image/bmp';
    default: return null;
  }
}

async function collectDownload(content: AsyncIterable<Uint8Array>, maxBytes: number): Promise<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of content) {
    const remaining = maxBytes - size;
    if (remaining <= 0) break;
    const limitedChunk = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    chunks.push(limitedChunk);
    size += limitedChunk.byteLength;
  }
  const buffer = new ArrayBuffer(size);
  const result = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method tidak didukung.' }, 405);
  const denied = await requireAdmin(req);
  if (denied) return denied;

  let client: ImapFlow | null = null;
  let account_id_used: string | null = null;
  try {
    const body = await req.json();
    const { action, account_id } = body;

    if (action === 'states') {
      const { data, error } = await admin
        .from('email_unread_states')
        .select('account_id, unseen, total, checked_at, last_error, failures');
      if (error) throw error;
      return jsonResponse({ states: data || [] });
    }

    if (!account_id) return jsonResponse({ error: 'account_id wajib diisi.' }, 400);
    account_id_used = account_id;

    // Jalur cepat cache daftar: periksa email_list_cache SEBELUM membuka
    // koneksi IMAP. Urutan ini penting — sebelumnya pengecekan cache berada
    // SETELAH getPooledClient(), sehingga setiap akun yang koneksinya dingin
    // tetap membayar handshake IMAP yang lambat (3-15 detik) walau datanya
    // sudah ada di cache; hanya akun yang kebetulan pool-nya hangat yang
    // terasa instan. Itulah sumber inkonsistensi antar-akun. Sekarang cache
    // hit selalu milidetik, cache miss baru membuka IMAP seperti biasa.
    // Pencarian (query) tidak pernah di-cache dan selalu lewat IMAP.
    if (action === 'list') {
      const folder = typeof body.folder === 'string' && body.folder ? body.folder : 'INBOX';
      const pageSizeValue = Number(body.page_size ?? body.limit ?? 50);
      const requestedPage = Number(body.page ?? 1);
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      const validPaging = Number.isInteger(pageSizeValue) && pageSizeValue >= 1
        && Number.isInteger(requestedPage) && requestedPage >= 1;
      if (!query && validPaging) {
        const pageSize = Math.min(pageSizeValue, 100);
        const { data: cachedRow, error: cacheError } = await admin
          .from('email_list_cache')
          .select('payload, updated_at')
          .eq('account_id', account_id)
          .eq('folder', folder)
          .eq('page', requestedPage)
          .eq('page_size', pageSize)
          .maybeSingle();
        if (cacheError) {
          console.warn('email-imap: baca email_list_cache gagal, lanjut ke IMAP:', cacheError.message);
        } else if (cachedRow?.payload) {
          const cacheAgeMs = Date.now() - new Date(cachedRow.updated_at as string).getTime();
          let watchAccount = false;
          if (cacheAgeMs > LIST_CACHE_TTL_WATCH_MS) {
            const { data: accRow } = await admin
              .from('email_accounts')
              .select('watch_notif')
              .eq('id', account_id)
              .maybeSingle();
            watchAccount = accRow?.watch_notif === true;
          }
          // Semua akun (termasuk watch) langsung disajikan dari cache:
          // membuka daftar tidak boleh menunggu IMAP. Bedanya hanya pada
          // urgensi refresh latar di bawah — untuk akun watch yang cache-nya
          // melewati TTL, refresh latar dijalankan segera (dan request
          // berikutnya yang datang setelah refresh selesai akan melihat
          // email baru), sedangkan akun lain memakai refresh latar biasa.
          scheduleListCacheRefreshCoalesced(account_id, folder, requestedPage, pageSize);
          return jsonResponse(cachedRow.payload);
        }
      }
    }

    // Jalur cepat cache isi pesan: sama seperti cache daftar, periksa
    // email_message_cache SEBELUM membuka koneksi IMAP. Cache hit langsung
    // dikembalikan (milidetik) dan penandaan \Seen dilakukan di latar.
    // Cache miss jatuh ke jalur IMAP di bawah, yang hasilnya ditulis balik
    // ke cache agar pembukaan berikutnya instan.
    // Mode peek (prefetch frontend): isi dikembalikan & di-cache TANPA
    // menandai \Seen — pesan hanya benar-benar "dibaca" saat admin
    // mengkliknya (request read biasa).
    if (action === 'read') {
      const readFolder = typeof body.folder === 'string' && body.folder ? body.folder : 'INBOX';
      const readUid = Number(body.uid);
      const peek = body.peek === true;
      if (Number.isInteger(readUid) && readUid > 0) {
        const cached = await getCachedMessage(account_id, readFolder, readUid);
        if (cached) {
          if (!peek) scheduleMarkSeenCoalesced(account_id, readFolder, readUid);
          return jsonResponse({ message: cached });
        }
      }
    }

    const acc = await getAccount(account_id);
    client = await getPooledClient(account_id, acc);

    if (action === 'folders') {
      const list = await client.list();
      const folders = list
        .filter((f: { flags?: Set<string> }) => !f.flags?.has?.('\\Noselect'))
        .map((f: { path: string; name?: string; specialUse?: string }) => ({ path: f.path, name: specialUseLabel(f) }));
      return jsonResponse({ folders });
    }

    if (action === 'unseen') {
      const folder = body.folder || 'INBOX';
      const status = await client.status(folder, { unseen: true, messages: true });
      return jsonResponse({ unseen: status.unseen || 0, total: status.messages || 0 });
    }

    if (action === 'list') {
      const folder = body.folder || 'INBOX';
      const pageSizeValue = Number(body.page_size ?? body.limit ?? 50);
      if (!Number.isInteger(pageSizeValue) || pageSizeValue < 1) {
        return jsonResponse({ error: 'page_size harus berupa bilangan bulat positif.' }, 400);
      }
      const pageSize = Math.min(pageSizeValue, 100);
      const requestedPage = Number(body.page ?? 1);
      if (!Number.isInteger(requestedPage) || requestedPage < 1) {
        return jsonResponse({ error: 'page harus berupa bilangan bulat positif.' }, 400);
      }
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      const lock = await client.getMailboxLock(folder);
      const messages: Array<Record<string, unknown>> = [];
      let total = 0;
      let page = requestedPage;
      try {
        const mailboxTotal = client.mailbox && 'exists' in client.mailbox ? client.mailbox.exists : 0;
        let range: string | number[] | null = null;
        let useUid = false;
        if (query) {
          const matchingUids: number[] = await client.search({
            or: [{ from: query }, { to: query }, { subject: query }],
          }, { uid: true }) || [];
          matchingUids.sort((a, b) => b - a);
          total = matchingUids.length;
          const totalPages = Math.max(1, Math.ceil(total / pageSize));
          page = Math.min(requestedPage, totalPages);
          range = matchingUids.slice((page - 1) * pageSize, page * pageSize);
          useUid = true;
        } else {
          total = mailboxTotal;
          const totalPages = Math.max(1, Math.ceil(total / pageSize));
          page = Math.min(requestedPage, totalPages);
          if (total > 0) {
            const to = total - (page - 1) * pageSize;
            const from = Math.max(1, to - pageSize + 1);
            range = `${from}:${to}`;
          }
        }
        if (range && (typeof range === 'string' || range.length > 0)) {
          const fetchOptions = { envelope: true, flags: true, uid: true };
          const fetchIterator = useUid
            ? client.fetch(range as number[], fetchOptions, { uid: true })
            : client.fetch(range as string, fetchOptions);
          for await (const msg of fetchIterator) {
            messages.push({
              uid: msg.uid,
              subject: msg.envelope?.subject || '',
              from: formatAddr(msg.envelope?.from?.[0]),
              // FIX: sertakan field 'to' supaya folder Terkirim bisa tampilkan alamat tujuan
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
      const payload = {
        messages,
        total,
        page,
        page_size: pageSize,
        total_pages: Math.max(1, Math.ceil(total / pageSize)),
      };
      if (!query) {
        const { error: cacheUpsertError } = await admin.from('email_list_cache').upsert({
          account_id,
          folder,
          page,
          page_size: pageSize,
          payload,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'account_id,folder,page,page_size' });
        if (cacheUpsertError) console.warn('email-imap: tulis email_list_cache gagal (abaikan):', cacheUpsertError.message);
      }
      return jsonResponse(payload);
    }

    if (action === 'attachment') {
      const folder = body.folder || 'INBOX';
      const uid = body.uid;
      const partId = typeof body.part === 'string' ? body.part : '';
      if (!uid) return jsonResponse({ error: 'uid wajib diisi.' }, 400);
      if (!/^\d+(?:\.\d+)*$/.test(partId)) return jsonResponse({ error: 'Bagian lampiran tidak valid.' }, 400);

      const lock = await client.getMailboxLock(folder);
      try {
        const fetched = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
        if (!fetched?.bodyStructure) {
          return jsonResponse({ error: 'Struktur isi email tidak tersedia dari server IMAP.' }, 502);
        }
        const attachment = getMessageParts(fetched.bodyStructure as MessageStructure)
          .attachments.find((part) => part.part === partId);
        if (!attachment) return jsonResponse({ error: 'Lampiran tidak ditemukan.' }, 404);
        if (!isWithinAttachmentLimits(attachment.size, 0)) {
          return jsonResponse({ error: 'Ukuran lampiran tidak diketahui atau melebihi batas unduhan 25 MB.' }, 413);
        }

        const downloaded = await client.download(String(uid), attachment.part, {
          uid: true,
          maxBytes: MAX_ATTACHMENT_BYTES,
        });
        if (!downloaded?.content || typeof downloaded.content[Symbol.asyncIterator] !== 'function') {
          return jsonResponse({ error: 'Isi lampiran tidak tersedia dari server IMAP.' }, 502);
        }
        const content = await collectDownload(downloaded.content, MAX_ATTACHMENT_BYTES);
        if (req.headers.get('accept') !== 'application/octet-stream') {
          return jsonResponse({
            attachment: {
              filename: partFilename(attachment) || 'lampiran',
              content_type: attachment.type || 'application/octet-stream',
              size: attachment.size || content.byteLength,
              content: Buffer.from(content).toString('base64'),
            },
          });
        }
        return new Response(content, {
          headers: {
            ...corsHeaders,
            'Content-Type': attachment.type || 'application/octet-stream',
            'Content-Length': String(content.byteLength),
            'Cache-Control': 'no-store',
          },
        });
      } finally {
        lock.release();
      }
    }

    if (action === 'read') {
      const folder = body.folder || 'INBOX';
      const uid = body.uid;
      if (!uid) return jsonResponse({ error: 'uid wajib diisi.' }, 400);
      const peek = body.peek === true;
      const lock = await client.getMailboxLock(folder);
      let result: Record<string, unknown> | null = null;
      try {
        const fetched = await client.fetchOne(String(uid), { envelope: true, bodyStructure: true }, { uid: true });
        if (!fetched?.bodyStructure) {
          return jsonResponse({ error: 'Struktur isi email tidak tersedia dari server IMAP.' }, 502);
        }

        // Builder bersama dengan poll worker: payload identik, sehingga isi
        // yang dihangatkan poll worker bisa dipakai langsung di jalur cepat.
        result = await buildMessageReadPayload(client, Number(uid), fetched);
        if (!peek) {
          try {
            await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
          } catch (flagErr) {
            console.error('Gagal menandai pesan sebagai sudah dibaca:', flagErr);
          }
        }
      } finally {
        lock.release();
      }
      // Tulis balik ke cache isi agar pembukaan berikutnya (perangkat lain
      // sekalipun) langsung milidetik tanpa menunggu IMAP dingin.
      if (result) await putCachedMessage(account_id, folder, Number(uid), result);
      return jsonResponse({ message: result });
    }

    if (action === 'delete') {
      const folder = body.folder || 'INBOX';
      const uid = body.uid;
      if (!uid) return jsonResponse({ error: 'uid wajib diisi.' }, 400);
      const mailboxes = await client.list();
      const sourceMailbox = mailboxes.find((mailbox: MailboxInfo) => mailbox.path === folder) ?? { path: folder };
      const trashMailbox = findTrashMailbox(mailboxes);
      const lock = await client.getMailboxLock(folder);
      try {
        if (isTrashMailbox(sourceMailbox)) {
          await client.messageDelete(String(uid), { uid: true });
        } else {
          if (!trashMailbox) {
            throw new Error('Folder Sampah tidak ditemukan di server email; email tidak dihapus.');
          }
          await client.messageMove(String(uid), trashMailbox.path, { uid: true });
        }
      } finally {
        lock.release();
      }
      // Pesan keluar dari folder ini (hapus permanen atau pindah ke Sampah):
      // buang cache isinya supaya UID yang sama di folder ini tidak pernah
      // menyajikan isi lama. UID di Sampah adalah UID baru di folder tujuan,
      // jadi tidak berbagi kunci dengan baris ini.
      await admin.from('email_message_cache')
        .delete()
        .eq('account_id', account_id)
        .eq('folder', folder)
        .eq('uid', Number(uid));
      // Cache daftar untuk folder sumber WAJIB dibuang juga. Tanpa langkah
      // ini, request list berikutnya langsung menyajikan payload lama dari
      // email_list_cache (jalur cepat di atas) — pesan yang sudah berhasil
      // dihapus/dipindah di server IMAP tetap muncul di layar, dan pengguna
      // tidak melihat error apa pun karena operasi IMAP-nya sendiri sukses.
      // Untuk pemindahan ke Sampah, cache daftar folder Sampah juga dibuang
      // agar email yang baru masuk Sampah tidak menunggu refresh latar.
      // Kegagalan invalidasi hanya dicatat: operasi hapus di server sudah
      // berhasil dan tidak boleh dilaporkan gagal ke pengguna.
      const foldersToInvalidate = new Set<string>([folder]);
      if (trashMailbox && !isTrashMailbox(sourceMailbox)) foldersToInvalidate.add(trashMailbox.path);
      for (const f of foldersToInvalidate) {
        const { error: listCacheError } = await admin.from('email_list_cache')
          .delete()
          .eq('account_id', account_id)
          .eq('folder', f);
        if (listCacheError) {
          console.warn('email-imap: invalidasi email_list_cache folder ' + f + ' gagal (abaikan):', listCacheError.message);
        }
      }
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: 'Aksi tidak dikenal.' }, 400);
  } catch (err) {
    console.error('email-imap error:', err);
    if (account_id_used) connectionPool.delete(account_id_used);
    if (client) { try { client.close(); } catch { /* noop */ } }
    let message = err instanceof Error ? err.message : String(err);
    // Terjemahkan kegagalan koneksi sesaat menjadi pesan yang bisa ditindak:
    // pengguna perlu tahu permintaannya belum dijalankan sama sekali (email
    // tidak berubah) dan cukup mencoba lagi beberapa detik kemudian.
    if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|CONNECT_TIMEOUT|GREEETING_TIMEOUT|Failed to established connection|Failed to receive greeting/i.test(message)) {
      message = 'Server email sedang menolak/menunda koneksi (kemungkinan sibuk). Permintaan belum dijalankan dan email tidak berubah — silakan coba lagi dalam beberapa detik.';
    }
    return jsonResponse({ error: message || 'Terjadi kesalahan.' }, 500);
  }
});
