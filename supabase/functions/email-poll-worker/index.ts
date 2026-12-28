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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method tidak didukung.' }, 405);

  const authHeader = req.headers.get('authorization') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const authorizedByServiceRole = serviceRoleKey && authHeader === `Bearer ${serviceRoleKey}`;
  if (!authorizedByServiceRole) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
  }

  let force = false;
  let activeAccountId = '';
  try {
    const body = await req.json();
    force = body?.force === true;
    activeAccountId = typeof body?.active_account_id === 'string' ? body.active_account_id : '';
  } catch {
    // Cron sering mengirim body kosong.
  }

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
  let success = 0;
  let failed = 0;

  // Konkurensi 4 -> 2: server mail cPanel membatasi koneksi bersamaan;
  // lonjakan 4 koneksi IMAP baru tiap 15 detik ikut memperlambat
  // cold-connect panggilan user di email-imap.
  await runLimited(queue, 2, async (row) => {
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
      // Hangatkan cache daftar bersama (halaman 1 INBOX, page_size 10 —
      // sama dengan MAIL_PAGE_SIZE frontend) memakai koneksi IMAP yang
      // sudah terbuka ini. Dengan begitu pembukaan daftar email pertama di
      // browser/device mana pun dijawab dari email_list_cache dalam
      // hitungan milidetik, bukan menunggu handshake IMAP yang lambat.
      // Kegagalan penghangatan tidak menggagalkan polling badge.
      try {
        const pageSize = 10;
        const lock = await client.getMailboxLock('INBOX');
        try {
          const messages: Array<Record<string, unknown>> = [];
          if (total > 0) {
            const to = total;
            const from = Math.max(1, to - pageSize + 1);
            for await (const msg of client.fetch(`${from}:${to}`, { envelope: true, flags: true, uid: true })) {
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
        } finally {
          lock.release();
        }
      } catch (warmErr) {
        console.warn('Penghangatan cache daftar email gagal:', accountId, warmErr instanceof Error ? warmErr.message : String(warmErr));
      }
      const { data: currentState, error: readStateError } = await admin
        .from('email_unread_states')
        .select('unseen, total, last_error, failures')
        .eq('account_id', accountId)
        .maybeSingle();
      if (readStateError) throw readStateError;
      if (!currentState || currentState.unseen !== unseen || currentState.total !== total ||
        currentState.last_error !== null || currentState.failures !== 0) {
        const { error: stateError } = await admin
          .from('email_unread_states')
          .upsert({ account_id: accountId, unseen, total, checked_at: now, last_error: null, failures: 0 });
        if (stateError) throw stateError;
      }

      // Interval akun non-watch 180s -> 300s: badge tetap segar dalam hitungan
      // menit, beban koneksi IMAP latar berkurang ~40%.
      const nextInterval = row.watch_notif ? 60_000 : 300_000;
      const { error: queueError } = await admin
        .from('email_poll_queue')
        .update({ next_run_at: new Date(Date.now() + nextInterval).toISOString(), failures: 0, last_error: null, claimed_at: null, updated_at: now })
        .eq('account_id', accountId);
      if (queueError) throw queueError;
      success++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const nextFailures = failures + 1;
      const base = row.watch_notif ? 60_000 : 300_000;
      const delay = Math.min(base * Math.pow(2, nextFailures), 600_000);
      const now = new Date().toISOString();
      const { error: stateError } = await admin.from('email_unread_states').update({
        checked_at: now,
        last_error: message,
        failures: nextFailures,
      }).eq('account_id', accountId);
      const { error: queueError } = await admin.from('email_poll_queue').update({
        next_run_at: new Date(Date.now() + delay).toISOString(),
        failures: nextFailures,
        last_error: message,
        claimed_at: null,
        updated_at: now,
      }).eq('account_id', accountId);
      failed++;
      if (stateError || queueError) {
        console.error('Gagal menyimpan status polling email:', accountId, stateError?.message || queueError?.message);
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

  return jsonResponse({ processed: queue.length, success, failed });
});
