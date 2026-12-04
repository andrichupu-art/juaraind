# Supabase Usage Monitoring in Settings

> Binds to [DESIGN.md](./DESIGN.md). Every screen must read as the same product if placed side by side.

## Design Read and direction

Technical / utilitarian, expressed through a Swiss grid: precise labels, tabular values, and ruled rows. Existing Juara navy/gold and typography remain unchanged. No dashboard-card wall or decorative charts.

## Goal and user

An authenticated Juara administrator wants to check the project's Free-plan usage and quickly identify which Supabase service is consuming quota fastest, without exposing a Supabase Management API credential in the browser.

## Scope and trust boundary

- Add a `Monitoring Supabase` section in the existing gear/settings modal, preserving account management behavior.
- Fetch actual provider usage through a new admin-authenticated Edge Function that proxies the Supabase Management API.
- Require the server secret `SUPABASE_MANAGEMENT_API_TOKEN`. Never accept or return this token from the browser.
- Show supported current usage, plan quota, remaining amount, and percentage only when returned by the provider/API. If exact quota is not available, mark it as unavailable instead of deriving or fabricating it.
- Include a compact per-service trend sourced from stored snapshots; label sampling cadence and timestamp. Store only usage metadata, never email content or credentials.
- Include a provider Dashboard link for logs/metrics that the Management API does not expose.
- Manual refresh only by default. Do not schedule background sampling without an explicit configured schedule.

## User flow

### Flow: Check project usage

**Goal:** Inspect current quota usage and detect a rising service.

1. Admin opens gear/settings and selects `Monitoring Supabase`.
2. The page shows loading state and requests the monitoring Edge Function.
3. If configured, current totals and supported quotas render with an update timestamp; history shows available recorded samples.
4. Admin optionally presses `Muat ulang`.
5. If not configured, show which server secret is missing and a link/instructions to the Supabase project settings; never request a PAT in a normal text field.
6. If provider request fails, retain last successful snapshot with its timestamp, clearly mark it stale, and offer retry.

### Branches and edge cases

- Invalid/expired Management API token: show an authorization error without leaking provider response details or token.
- Provider rate limit: retain previous data, explain retry later, and avoid automatic tight retries.
- No historical samples: show current usage and explain that trend begins after additional successful samples.
- Realtime/network offline: usage monitoring remains manual; show last updated time and offline/error state.
- Session expires or user lacks admin claim: existing login/access-denied behavior applies.
- Refresh pressed repeatedly: disable the action while the request is in flight.
- On mobile, rows wrap labels and values without horizontal scrolling.

## Layout

- Modal header: title, short explanation, close action.
- Secondary tab/navigation row: `Akun Email` and `Monitoring Supabase`.
- Monitoring overview: a single summary strip for billing-cycle context and last updated time.
- Main content: ruled list/table of service metrics, not equal-sized cards.
- Each row: service name, used / included amount, remaining amount, slim threshold bar, and status label.
- Trend area: compact timeline/list below usage rows, only for services with at least two samples. Avoid decorative charting with insufficient data.
- Footer: `Muat ulang` as the sole primary action; provider dashboard link is subordinate.

## Component: Usage Monitor

### Purpose
Display supported project usage measurements and highlight threshold proximity.

### Data contract

```ts
interface UsageMetric {
  key: string;
  label: string;
  used: number;
  quota: number | null;
  unit: string;
  periodStart: string | null;
  periodEnd: string | null;
  observedAt: string;
  source: 'management-api';
}

interface UsageSnapshot {
  fetchedAt: string;
  plan: string | null;
  metrics: UsageMetric[];
  history: Array<{ key: string; observedAt: string; used: number }>;
  dashboardUrl: string;
}
```

### States

| State | Visual | Behavior |
|-------|--------|----------|
| Loading | Inline status and skeleton rows | Disable refresh; announce loading |
| Ready | Metric rows, usage ratio, last update | No auto-refresh; manual refresh |
| Near quota | Amber marker and plain-language warning | Threshold based only on actual quota |
| Critical | Red marker and explicit remaining amount | Do not imply data loss or auto-upgrade |
| Partial | Available metrics plus unavailable labels | Keep supported metrics usable |
| Unconfigured | Clear missing-secret notice and setup link | No credential input in browser |
| Error | Error message and retry | Preserve previous snapshot as stale when available |
| Empty history | Current metrics and explanation | Trend appears after another sample |

### Accessibility

- Metric list uses semantic table headers on desktop and labelled definition rows on narrow screens.
- Progress indicator has accessible name/value text; color is never the sole status signal.
- Refresh is a real button with disabled/busy states and `aria-live="polite"` result announcement.
- Tabs use existing app patterns; keyboard Tab, Enter/Space activation, visible focus, Escape closes modal.
- At least 44px touch target on mobile. Respect reduced motion.

### Responsive behavior

- Desktop: values align in columns within modal width.
- Mobile: each metric becomes a two-line ruled row; text wraps; refresh spans available width.
- Avoid horizontal scrolling at all widths.

## API and implementation handoff

- Target: engineering agent for the existing static HTML/CSS app and Supabase Edge Functions.
- The project is vanilla HTML/JS, not React. Preserve its existing CSS tokens and modal patterns; do not introduce a framework.
- Add an Edge Function with `requireAdmin`, server-only Management API token, strict timeout, minimal response projection, and explicit error mapping.
- Confirm exact Management API paths and response shapes against current official Supabase documentation during implementation. Do not guess missing metrics or quotas.
- Persist deduplicated usage snapshots only when values change or at a conservative manual sample cadence; cap retained history.
- Protect any snapshot table with RLS restricted to admin claims. Do not expose a Management API token, service-role key, raw provider payload, project secrets, or logs containing credentials.
- Update service-worker cache version with the UI.
- Required server setup: configure `SUPABASE_MANAGEMENT_API_TOKEN` as a Supabase secret. If unavailable, the UI must show `Belum dikonfigurasi`.
- Deployment of an Edge Function and frontend may be separate. Report clearly which pieces were deployed and which require the user to configure a secret.

## Acceptance criteria

- [ ] Monitoring appears inside existing settings without breaking account settings.
- [ ] Real usage is retrieved only through an admin-protected server endpoint.
- [ ] No credential or service-role key is present in frontend files or responses.
- [ ] Quotas and remaining values are shown only when supported by provider data.
- [ ] Missing secret, provider error, rate limit, partial data, empty history, and stale data are explicit.
- [ ] Refresh is manual and deduplicated; no background schedule is added.
- [ ] Snapshot history stores metadata only, is deduplicated, bounded, and admin-protected.
- [ ] Layout follows locked Juara tokens and works on mobile and keyboard/screen reader.
- [ ] JavaScript and Edge Function checks pass; database migration is applied before endpoint deployment.
