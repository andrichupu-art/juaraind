import { createClient } from 'npm:@supabase/supabase-js@2';
import { ImapFlow } from 'npm:imapflow@1.0.98';
import { requireAdmin } from '../_shared/auth.ts';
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

// Deadline internal per panggilan. Batas runtime Supabase Edge Functions
// (plan gratis: CPU 50 ms, wall-clock 60 dtk, memori isolate 256 MB) membuat
// siklus poll yang mengunduh isi email mati di tengah jalan dengan
// WORKER_RESOURCE_LIMIT (HTTP 546) / timeout (504) — antrean menumpuk dan
// badge tidak pernah segar. Deadline ini membuat siklus berhenti bersih
// sebelum batas tercapai; akun yang belum terproses dikembalikan ke antrean
// (claimed_at bersih, next_run_at segera) untuk siklus berikutnya, bukan
// hilang atau terkunci menunggu stale-claim 10 menit.
const POLL_DEADLINE_MS = 45_000;
const POLL_MAX_BODIES_PER_ACCOUNT = 3;
const WARM_SKIP_RESERVE_MS = 8_000;

function makeDeadline(deadlineMs: number) {
  const startedAt = Date.now();
  return {
    expired: () => Date.now() - startedAt >= deadlineMs,
    remainingMs: () => Math.max(0, deadlineMs - (Date.now() - startedAt)),
  };
}
type PollDeadline = ReturnType<typeof makeDeadline>;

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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method tidak didukung.' }, 405);

  const authHeader = req.headers.get('authorization') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const authorizedByServiceRole = serviceRoleKey && authHeader === `Bearer ${serviceRoleKey}`;
  // Token pemicu khusus untuk scheduler eksternal (GitHub Actions terjadwal).
  // Jalur Bearer service-role mentok di rotasi kunci proyek: kunci
  // service_role yang dipakai di dalam fungsi bisa berbeda dari kunci proyek
  // saat ini, sehingga pemicu eksternal yang membawa kunci proyek ditolak.
  // Token ini adalah rahasia function tersendiri (POLL_TRIGGER_TOKEN) yang
  // nilainya sama di GitHub secret pemanggil; ia hanya membuka siklus poll
  // yang sama dengan yang sudah bisa dipicu admin dari frontend.
  const pollTriggerToken = Deno.env.get('POLL_TRIGGER_TOKEN') || '';
  // Token pemicu dikirim lewat header khusus, BUKAN Bearer: gateway Edge
  // Functions memvalidasi Bearer sebagai JWT kunci proyek dan menolak token
  // non-JWT dengan UNAUTHORIZED_INVALID_JWT_FORMAT sebelum fungsi berjalan.
  // Header khusus tidak disentuh gateway, jadi fungsi yang membandingkannya
  // sendiri dengan rahasia POLL_TRIGGER_TOKEN.
  const triggerHeader = req.headers.get('x-poll-trigger-token') || '';
  const authorizedByTriggerToken = pollTriggerToken && triggerHeader === pollTriggerToken;
  if (!authorizedByServiceRole && !authorizedByTriggerToken) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
  }

  let force = false;
  let activeAccountId = '';
  let lite = false;
  try {
    const body = await req.json();
    force = body?.force === true;
    activeAccountId = typeof body?.active_account_id === 'string' ? body.active_account_id : '';
    lite = body?.lite === true;
  } catch {
    // Cron sering mengirim body kosong.
  }
  const deadline = makeDeadline(POLL_DEADLINE_MS);

  // Akun yang sedang dibuka admin SENGAJA dilewati worker: daftar emailnya
  // sudah dimuat langsung oleh frontend lewat email-imap, dan membuka koneksi
  // IMAP kedua ke akun yang sama hanya berebut slot koneksi server mail dan
  // memperlambat panggilan user. Badge akun aktif tetap akurat dari
  // refreshMailListSilently/probe di frontend. Karena itu active_account_id
  // TIDAK lagi diprioritaskan/dijadwalkan ulang di sini.
  const limitRaw = 12;
  const { data: accounts, error: claimError } = await admin.rpc('claim_email_poll_accounts', {
    p_limit: limitRaw,
    p_force: force,
  });
  if (claimError) return jsonResponse({ error: claimError.message }, 500);

  const claimed = Array.isArray(accounts) ? accounts as Array<Record<string, unknown>> : [];
  const queue = activeAccountId
    ? claimed.filter((row) => String(row.account_id) !== activeAccountId)
    : claimed;
  // Akun aktif yang terlanjur ter-claim dikembalikan ke antrean dengan
  // claimed_at bersih supaya tidak terkunci menunggu stale-claim (10 menit).
  const skippedActive = claimed.filter((row) => String(row.account_id) === activeAccountId);
  if (skippedActive.length) {
    await admin.from('email_poll_queue').update({
      claimed_at: null,
      next_run_at: new Date(Date.now() + 60_000).toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('account_id', activeAccountId);
  }
  const accountIds = queue.map((row) => String(row.account_id));
  const { data: queueStates, error: queueStatesError } = accountIds.length
    ? await admin.from('email_poll_queue').select('account_id, last_error').in('account_id', accountIds)
    : { data: [], error: null };
  if (queueStatesError) return jsonResponse({ error: queueStatesError.message }, 500);
  const previousErrors = new Map(
    (queueStates || []).map((state) => [String(state.account_id), state.last_error as string | null]),
  );
  // Keadaan unread/total sebelum siklus ini, untuk keputusan poll ringan:
  // bila total dan unseen tidak berubah, isi mailbox sama persis dengan
  // siklus lalu — FETCH envelope + upsert cache hanya membakar waktu siklus
  // dan menunda akun berikutnya. Siklus seperti itu cukup mencatat badge.
  const { data: prevUnreadRows } = accountIds.length
    ? await admin.from('email_unread_states').select('account_id, total, unseen').in('account_id', accountIds)
    : { data: [] as Array<{ account_id: string; total: number; unseen: number }> };
  const previousUnread = new Map(
    (prevUnreadRows || []).map((s) => [String(s.account_id), { total: Number(s.total) || 0, unseen: Number(s.unseen) || 0 }]),
  );
  let success = 0;
  let failed = 0;
  let warmedLists = 0;
  let skippedWarm = 0;
  // Akun yang terlewati karena deadline tercapai sebelum sempat diproses.
  // Konkurensi 2 membuat "terlewati" selalu berada di ekor antrean claimed,
  // jadi aman dikembalikan ke antrean tanpa menyentuh akun yang sudah selesai.
  const deferredAccountIds: string[] = [];

  // Konkurensi 4 -> 2: server mail cPanel membatasi koneksi bersamaan;
  // lonjakan 4 koneksi IMAP baru tiap 15 detik ikut memperlambat
  // cold-connect panggilan user di email-imap.
  await runLimited(queue, 2, async (row) => {
    if (deadline.expired()) {
      deferredAccountIds.push(String(row.account_id));
      return;
    }
    const accountId = String(row.account_id);
    const failures = Number(row.failures) || 0;
    const previousError = previousErrors.get(accountId) || null;
    let client: ImapFlow | null = null;
    try {
      const password = await decryptPassword(String(row.password_enc));
      client = new ImapFlow({
        host: String(row.imap_host || 'mail.juaraind.com'),
        port: Number(row.imap_port) || 993,
        secure: true,
        auth: { user: String(row.email), pass: password },
        logger: false,
        // Selaras email-imap: server IMAP terukur lambat (TLS 3-8,5s,
        // greeting s.d. 5,6s). Timeout 5s akan mematahkan koneksi sehat.
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 30000,
      });
      client.on('error', () => {});
      await client.connect();
      const status = await client.status('INBOX', { unseen: true, messages: true });

      const unseen = Number(status.unseen) || 0;
      const total = Number(status.messages) || 0;
      const now = new Date().toISOString();
      // Badge + antrean dicatat DULU, sebelum warming daftar/isi. Satu RPC
      // atomik (complete_email_poll) menggantikan baca-state + upsert state
      // + update queue (3 request REST) menjadi 1 request. Dengan urutan ini,
      // kegagalan atau keterpotongan warming tidak lagi menggagalkan polling
      // badge — siklus tetap tercatat sukses walau warming terpotong deadline.
      const nextIntervalSeconds = row.watch_notif ? 60 : 300;
      const { error: completeError } = await admin.rpc('complete_email_poll', {
        p_account_id: accountId,
        p_success: true,
        p_unseen: unseen,
        p_total: total,
        p_interval_seconds: nextIntervalSeconds,
      });
      if (completeError) throw completeError;
      success++;
      // Hangatkan cache daftar bersama (halaman 1 INBOX, page_size 10 —
      // sama dengan MAIL_PAGE_SIZE frontend) memakai koneksi IMAP yang
      // sudah terbuka ini. Dengan begitu pembukaan daftar email pertama di
      // browser/device mana pun dijawab dari email_list_cache dalam
      // hitungan milidetik, bukan menunggu handshake IMAP yang lambat.
      // Kegagalan penghangatan tidak menggagalkan polling badge.
      // Poll ringan: warming daftar/isi hanya dilakukan bila ada perubahan
      // (total/unseen berubah sejak siklus lalu) atau mode lite tidak diminta.
      // Siklus terjadwal dari server memakai lite=true untuk sekadar mencatat
      // badge dengan cepat; warming penuh tetap terjadi pada siklus frontend
      // saat ada email baru, dan daftar yang dibuka user selalu disegarkan
      // jalur email-imap.
      const previousUnreadState = previousUnread.get(accountId);
      const changed = !previousUnreadState || previousUnreadState.total !== total || previousUnreadState.unseen !== unseen;
      if (!lite && changed) {
      try {
        const pageSize = 10;
        const lock = await client.getMailboxLock('INBOX');
        const warmUids: number[] = [];
        try {
          const messages: Array<Record<string, unknown>> = [];
          if (total > 0) {
            const to = total;
            const from = Math.max(1, to - pageSize + 1);
            for await (const msg of client.fetch(`${from}:${to}`, { envelope: true, flags: true, uid: true })) {
              warmUids.push(msg.uid);
              const fromAddr = msg.envelope?.from?.[0];
              const toAddr = msg.envelope?.to?.[0];
              messages.push({
                uid: msg.uid,
                subject: msg.envelope?.subject || '',
                from: fromAddr ? (fromAddr.name ? `${fromAddr.name} <${fromAddr.address || ''}>` : (fromAddr.address || '')) : '',
                to: toAddr ? (toAddr.name ? `${toAddr.name} <${toAddr.address || ''}>` : (toAddr.address || '')) : '',
                date: msg.envelope?.date || null,
                seen: msg.flags?.has?.('\\Seen') || false,
              });
            }
          }
          messages.sort((a, b) => new Date(b.date as string).getTime() - new Date(a.date as string).getTime());
          const { error: cacheError } = await admin.from('email_list_cache').upsert({
            account_id: accountId,
            folder: 'INBOX',
            page: 1,
            page_size: pageSize,
            payload: {
              messages,
              total,
              page: 1,
              page_size: pageSize,
              total_pages: Math.max(1, Math.ceil(total / pageSize)),
            },
            updated_at: now,
          }, { onConflict: 'account_id,folder,page,page_size' });
          if (cacheError) console.warn('Gagal menghangatkan cache daftar email:', accountId, cacheError.message);
          else warmedLists++;
        } finally {
          lock.release();
        }
        // Hangatkan cache ISI 10 pesan teratas halaman 1 memakai koneksi
        // yang sama, supaya klik baca email dijawab dari email_message_cache
        // dalam hitungan milidetik, bukan menunggu unduhan isi lewat IMAP
        // dingin. Isi pesan immutable per UID, jadi aman disimpan. Pesan
        // yang belum pernah di-cache saja yang diambil; kegagalan satu
        // pesan tidak menggagalkan yang lain maupun polling badge.
        // Dibatasi maks POLL_MAX_BODIES_PER_ACCOUNT pesan per akun per siklus
        // dan dilewati bila sisa waktu deadline menipis — pengunduhan isi
        // adalah bagian terberat siklus dan jalur warmer massal
        // (email-cache-warm bodies_only) yang menutup sisanya.
        if (warmUids.length) {
          const { data: existingRows } = await admin
            .from('email_message_cache')
            .select('uid')
            .eq('account_id', accountId)
            .eq('folder', 'INBOX')
            .in('uid', warmUids);
          const alreadyCached = new Set((existingRows || []).map((r) => Number(r.uid)));
          const missingUids = warmUids.filter((uid) => !alreadyCached.has(uid));
          let bodiesWarmed = 0;
          for (const uid of missingUids) {
            if (bodiesWarmed >= POLL_MAX_BODIES_PER_ACCOUNT) break;
            if (deadline.remainingMs() <= WARM_SKIP_RESERVE_MS) break;
            try {
              const fetched = await client.fetchOne(String(uid), { envelope: true, bodyStructure: true }, { uid: true });
              if (!fetched?.bodyStructure) continue;
              const payload = await buildMessageReadPayload(client, uid, fetched);
              const { error: msgCacheError } = await admin.from('email_message_cache').upsert({
                account_id: accountId,
                folder: 'INBOX',
                uid,
                payload,
                updated_at: now,
              }, { onConflict: 'account_id,folder,uid' });
              if (msgCacheError) console.warn('Gagal menghangatkan cache isi email:', accountId, uid, msgCacheError.message);
              else bodiesWarmed++;
            } catch (msgWarmErr) {
              console.warn('Penghangatan cache isi email gagal:', accountId, uid, msgWarmErr instanceof Error ? msgWarmErr.message : String(msgWarmErr));
            }
          }
        }
      } catch (warmErr) {
        console.warn('Penghangatan cache daftar email gagal:', accountId, warmErr instanceof Error ? warmErr.message : String(warmErr));
      }
      } else {
        skippedWarm++;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const nextFailures = failures + 1;
      const base = row.watch_notif ? 60_000 : 300_000;
      const delay = Math.min(base * Math.pow(2, nextFailures), 600_000);
      // Satu RPC atomik untuk jalur gagal juga (sebelumnya 2 request REST).
      // Backoff tetap: min(base * 2^failures, 600s) — tidak berubah.
      const { error: completeError } = await admin.rpc('complete_email_poll', {
        p_account_id: accountId,
        p_success: false,
        p_failures: nextFailures,
        p_error: message,
        p_delay_seconds: Math.round(delay / 1000),
      });
      failed++;
      if (completeError) {
        console.error('Gagal menyimpan status polling email:', accountId, completeError.message);
      }
      if (previousError !== message) {
        console.warn('Email poll failed:', accountId, message);
      }
    } finally {
      if (client) {
        try {
          if (client.usable) await client.logout();
        } catch { /* noop */ }
        try { client.close(); } catch { /* noop */ }
      }
    }
  });

  // Kembalikan akun yang belum sempat diproses karena deadline ke antrean
  // dengan claimed_at bersih dan next_run_at segera, supaya siklus berikutnya
  // (cron ~15 detik) langsung dapat meng-claim ulang tanpa menunggu
  // stale-claim 10 menit. Kegagalan pengembalian hanya dicatat — akun tetap
  // akan ter-claim lagi lewat jalur stale-claim seperti sebelumnya.
  if (deferredAccountIds.length) {
    const { error: releaseError } = await admin.from('email_poll_queue').update({
      claimed_at: null,
      next_run_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).in('account_id', deferredAccountIds);
    if (releaseError) {
      console.warn('Gagal mengembalikan akun terlewat deadline ke antrean:', releaseError.message);
    }
  }

  return jsonResponse({
    processed: queue.length,
    success,
    failed,
    lite,
    warmed_lists: warmedLists,
    skipped_warm: skippedWarm,
    deferred: deferredAccountIds.length,
    deadline_hit: deferredAccountIds.length > 0,
  });
});
