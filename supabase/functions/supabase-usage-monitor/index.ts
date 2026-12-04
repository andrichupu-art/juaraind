import { createClient } from 'npm:@supabase/supabase-js@2';
import { requireAdmin } from '../_shared/auth.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const MANAGEMENT_API_BASE = 'https://api.supabase.com/v1';
const REQUEST_TIMEOUT_MS = 10_000;
const SAME_VALUE_SAMPLE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const HISTORY_LIMIT_PER_SERVICE = 60;

type ServiceKey = 'auth' | 'realtime' | 'rest' | 'storage';
type SnapshotRow = { service_key: ServiceKey; used: number; observed_at: string };
type UsagePoint = {
  timestamp?: string;
  total_auth_requests?: number;
  total_realtime_requests?: number;
  total_rest_requests?: number;
  total_storage_requests?: number;
};

const serviceInfo: Record<ServiceKey, { label: string; apiField: keyof UsagePoint }> = {
  auth: { label: 'Auth', apiField: 'total_auth_requests' },
  realtime: { label: 'Realtime', apiField: 'total_realtime_requests' },
  rest: { label: 'REST API', apiField: 'total_rest_requests' },
  storage: { label: 'Storage', apiField: 'total_storage_requests' },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function errorState(status: number): string {
  if (status === 401 || status === 403) return 'provider_auth';
  if (status === 429) return 'rate_limited';
  return 'provider_unavailable';
}

function toResponse(rows: SnapshotRow[], options: {
  configured: boolean;
  stale?: boolean;
  error?: string;
  fetchedAt?: string | null;
}) {
  const grouped = new Map<ServiceKey, SnapshotRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.service_key) ?? [];
    list.push(row);
    grouped.set(row.service_key, list);
  }

  const metrics = [...grouped.entries()].map(([key, samples]) => {
    const latest = samples[0];
    return {
      key,
      label: serviceInfo[key].label,
      used: Number(latest.used),
      quota: null,
      remaining: null,
      percentage: null,
      unit: 'permintaan (interval 1 hari)',
      periodStart: null,
      periodEnd: null,
      observedAt: latest.observed_at,
      source: 'management-api' as const,
    };
  });
  const history = [...grouped.entries()].flatMap(([key, samples]) =>
    samples.slice(0, HISTORY_LIMIT_PER_SERVICE).map((sample) => ({
      key,
      observedAt: sample.observed_at,
      used: Number(sample.used),
    }))
  );

  return {
    configured: options.configured,
    stale: options.stale ?? false,
    error: options.error ?? null,
    fetchedAt: options.fetchedAt ?? rows[0]?.observed_at ?? null,
    plan: null,
    metrics,
    history,
    samplingCadence: 'manual',
    quotaAvailability: 'not_exposed_by_management_api',
    dashboardUrl: `https://supabase.com/dashboard/project/${projectRefFromUrl()}`,
  };
}

function projectRefFromUrl(): string {
  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  try {
    const host = new URL(supabaseUrl).hostname;
    const ref = host.split('.')[0];
    return /^[a-z]{20}$/.test(ref) ? ref : '';
  } catch {
    return '';
  }
}

async function loadSnapshots(admin: ReturnType<typeof createClient<any>>): Promise<SnapshotRow[]> {
  const { data, error } = await admin
    .from('supabase_usage_snapshots')
    .select('service_key,used,observed_at')
    .order('observed_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(2000);
  if (error) throw new Error('snapshot_read_failed');
  return (data ?? []) as SnapshotRow[];
}

function latestServiceValues(payload: unknown): Partial<Record<ServiceKey, number>> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('invalid_provider_payload');
  }
  const result = (payload as { result?: unknown }).result;
  if (!Array.isArray(result)) throw new Error('invalid_provider_payload');

  const points = result.filter((point): point is UsagePoint => {
    if (!point || typeof point !== 'object' || Array.isArray(point)) return false;
    const timestamp = (point as UsagePoint).timestamp;
    return typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp));
  }).sort((a, b) => Date.parse(a.timestamp!) - Date.parse(b.timestamp!));
  const latest = points.at(-1);
  if (!latest) return {};

  const values: Partial<Record<ServiceKey, number>> = {};
  for (const [key, info] of Object.entries(serviceInfo) as [ServiceKey, typeof serviceInfo[ServiceKey]][]) {
    const value = latest[info.apiField];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      values[key] = Math.floor(value);
    }
  }
  if (!Object.keys(values).length) throw new Error('invalid_provider_payload');
  return values;
}

function currentMetrics(
  values: Partial<Record<ServiceKey, number>>,
  observedAt: string,
) {
  return Object.entries(values).map(([rawKey, used]) => {
    const key = rawKey as ServiceKey;
    return {
      key,
      label: serviceInfo[key].label,
      used,
      quota: null,
      remaining: null,
      percentage: null,
      unit: 'permintaan (interval 1 hari)',
      periodStart: null,
      periodEnd: null,
      observedAt,
      source: 'management-api' as const,
    };
  });
}

async function fetchUsage(token: string, projectRef: string): Promise<Partial<Record<ServiceKey, number>>> {
  const url = new URL(`${MANAGEMENT_API_BASE}/projects/${projectRef}/analytics/endpoints/usage.api-counts`);
  url.searchParams.set('interval', '1day');
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`provider_status_${response.status}`);
  return latestServiceValues(await response.json());
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method tidak didukung.' }, 405);

  const denied = await requireAdmin(req);
  if (denied) return denied;

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Konfigurasi monitoring tidak tersedia.' }, 500);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let rows: SnapshotRow[];
  try {
    rows = await loadSnapshots(admin);
  } catch {
    return jsonResponse({ error: 'Gagal memuat data monitoring.' }, 500);
  }

  const token = Deno.env.get('SUPABASE_MANAGEMENT_API_TOKEN');
  if (!token) {
    return jsonResponse(toResponse(rows, { configured: false, stale: rows.length > 0 }));
  }

  const projectRef = projectRefFromUrl();
  if (!projectRef) {
    return jsonResponse(toResponse(rows, {
      configured: true,
      stale: rows.length > 0,
      error: 'provider_unavailable',
    }));
  }

  try {
    const values = await fetchUsage(token, projectRef);
    const observedAt = new Date().toISOString();
    const latestByService = new Map<ServiceKey, SnapshotRow>();
    for (const row of rows) {
      if (!latestByService.has(row.service_key)) latestByService.set(row.service_key, row);
    }

    const inserts: SnapshotRow[] = [];
    for (const [service_key, used] of Object.entries(values) as [ServiceKey, number][]) {
      const previous = latestByService.get(service_key);
      const sameValueLongEnough = previous &&
        Number(previous.used) === used &&
        Date.now() - Date.parse(previous.observed_at) >= SAME_VALUE_SAMPLE_INTERVAL_MS;
      if (!previous || Number(previous.used) !== used || sameValueLongEnough) {
        inserts.push({ service_key, used, observed_at: observedAt });
      }
    }

    if (inserts.length) {
      const { error } = await admin.from('supabase_usage_snapshots').insert(inserts);
      if (error) {
        const response = toResponse(rows, {
          configured: true,
          stale: false,
          error: 'snapshot_write_failed',
          fetchedAt: observedAt,
        });
        response.metrics = currentMetrics(values, observedAt);
        return jsonResponse(response);
      }
      rows = [...inserts, ...rows].sort(
        (a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at)
      ).slice(0, 2000);
    }

    const response = toResponse(rows, {
      configured: true,
      fetchedAt: observedAt,
    });
    response.metrics = currentMetrics(values, observedAt);
    return jsonResponse(response);
  } catch (error) {
    const statusMatch = error instanceof Error ? error.message.match(/^provider_status_(\d+)$/) : null;
    const state = statusMatch
      ? errorState(Number(statusMatch[1]))
      : 'provider_unavailable';
    return jsonResponse(toResponse(rows, {
      configured: true,
      stale: rows.length > 0,
      error: state,
    }));
  }
});
