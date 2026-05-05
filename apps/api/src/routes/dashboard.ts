import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { Hono } from "hono";

export interface DashboardRouteDeps {
  db: Database;
  log: Logger;
}

/**
 * Mobile-first read-only dashboard at GET /dashboard/:slug. Pilot 1 has
 * slug-only "auth" — anyone with the URL can view the brokerage's metrics.
 * Production needs proper auth (deferred to pilot 2). The dashboard renders
 * server-side so no anon-key Supabase client is ever shipped to the browser.
 *
 * Single page, no client-side JS, inline CSS. Cards: leak rate, leads
 * today, viewings today, recovered leads, cost today. Plus a 14-day mini-
 * trend of leak rate from the daily_reports table.
 */
export function createDashboardRoute(deps: DashboardRouteDeps): Hono {
  const route = new Hono();

  route.get("/dashboard/:slug", async (c) => {
    const slug = c.req.param("slug");
    const summary = await loadSummary(deps.db, slug);
    if (!summary) {
      return c.html(notFoundPage(slug), 404);
    }
    return c.html(dashboardHtml(summary));
  });

  return route;
}

interface DashboardSummary {
  brokerageName: string;
  brokerageSlug: string;
  aiPaused: boolean;
  aiPausedReason: string | null;
  reportDate: string;
  leadsReceived: number;
  leadsQualified: number;
  viewingsProposed: number;
  viewingsConfirmed: number;
  escalations: number;
  leakRatePercent: number | null;
  leakEventsCount: number;
  costTodayUsd: number;
  costYesterdayUsd: number;
  trend: Array<{ date: string; leakRate: number | null; leadsReceived: number }>;
}

async function loadSummary(db: Database, slug: string): Promise<DashboardSummary | null> {
  const today = new Date().toISOString().slice(0, 10);

  const rows = (await db.execute<{
    id: string;
    name: string;
    slug: string;
    ai_paused: boolean;
    ai_paused_reason: string | null;
    leads_received: number;
    leads_qualified: number;
    viewings_proposed: number;
    viewings_confirmed: number;
    escalations: number;
    leak_rate_percent: number | null;
    leak_events_count: number;
    cost_today_usd: number;
    cost_yesterday_usd: number;
  }>(
    sql`
      WITH today AS (
        SELECT
          (SELECT COUNT(*) FROM leads l
            WHERE l.brokerage_id = b.id
              AND l.first_contact_at::date = ${today}::date) AS leads_received,
          (SELECT COUNT(*) FROM leads l
            WHERE l.brokerage_id = b.id
              AND l.qualification_status = 'qualified'
              AND l.first_contact_at::date = ${today}::date) AS leads_qualified,
          (SELECT COUNT(*) FROM viewings v
            WHERE v.brokerage_id = b.id
              AND v.created_at::date = ${today}::date) AS viewings_proposed,
          (SELECT COUNT(*) FROM viewings v
            WHERE v.brokerage_id = b.id
              AND v.status = 'confirmed'
              AND v.created_at::date = ${today}::date) AS viewings_confirmed,
          (SELECT COUNT(*) FROM leads l
            WHERE l.brokerage_id = b.id
              AND l.escalated = true
              AND l.first_contact_at::date = ${today}::date) AS escalations,
          (SELECT COALESCE(SUM(total_estimated_usd), 0)::numeric FROM cost_tracking ct
            WHERE ct.brokerage_id = b.id
              AND ct.date = ${today}::date) AS cost_today_usd,
          (SELECT COALESCE(SUM(total_estimated_usd), 0)::numeric FROM cost_tracking ct
            WHERE ct.brokerage_id = b.id
              AND ct.date = (${today}::date - interval '1 day')) AS cost_yesterday_usd
        FROM brokerages b WHERE b.slug = ${slug} LIMIT 1
      ),
      latest_report AS (
        SELECT leak_rate_percent, leak_events_count
        FROM daily_reports dr
        INNER JOIN brokerages b ON b.id = dr.brokerage_id
        WHERE b.slug = ${slug}
        ORDER BY report_date DESC
        LIMIT 1
      )
      SELECT
        b.id, b.name, b.slug, b.ai_paused, b.ai_paused_reason,
        t.leads_received, t.leads_qualified,
        t.viewings_proposed, t.viewings_confirmed, t.escalations,
        COALESCE(lr.leak_rate_percent::numeric, 0) AS leak_rate_percent,
        COALESCE(lr.leak_events_count, 0) AS leak_events_count,
        t.cost_today_usd, t.cost_yesterday_usd
      FROM brokerages b
      LEFT JOIN today t ON true
      LEFT JOIN latest_report lr ON true
      WHERE b.slug = ${slug}
      LIMIT 1
    `,
  )) as unknown as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return null;

  const trendRows = (await db.execute<{
    report_date: string;
    leak_rate_percent: number | null;
    leads_received: number;
  }>(
    sql`
      SELECT
        TO_CHAR(report_date, 'YYYY-MM-DD') AS report_date,
        leak_rate_percent::numeric,
        leads_received
      FROM daily_reports dr
      INNER JOIN brokerages b ON b.id = dr.brokerage_id
      WHERE b.slug = ${slug}
        AND report_date >= current_date - interval '14 days'
      ORDER BY report_date ASC
    `,
  )) as unknown as Array<
    {
      report_date: string;
      leak_rate_percent: number | null;
      leads_received: number;
    } & Record<string, unknown>
  >;

  return {
    brokerageName: String(row.name),
    brokerageSlug: String(row.slug),
    aiPaused: Boolean(row.ai_paused),
    aiPausedReason: (row.ai_paused_reason as string | null) ?? null,
    reportDate: today,
    leadsReceived: Number(row.leads_received ?? 0),
    leadsQualified: Number(row.leads_qualified ?? 0),
    viewingsProposed: Number(row.viewings_proposed ?? 0),
    viewingsConfirmed: Number(row.viewings_confirmed ?? 0),
    escalations: Number(row.escalations ?? 0),
    leakRatePercent: row.leak_rate_percent != null ? Number(row.leak_rate_percent) : null,
    leakEventsCount: Number(row.leak_events_count ?? 0),
    costTodayUsd: Number(row.cost_today_usd ?? 0),
    costYesterdayUsd: Number(row.cost_yesterday_usd ?? 0),
    trend: trendRows.map((r) => ({
      date: r.report_date,
      leakRate: r.leak_rate_percent != null ? Number(r.leak_rate_percent) : null,
      leadsReceived: Number(r.leads_received),
    })),
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    if (c === "&") return "&amp;";
    if (c === "<") return "&lt;";
    if (c === ">") return "&gt;";
    if (c === '"') return "&quot;";
    return "&#39;";
  });
}

function notFoundPage(slug: string): string {
  return `<!doctype html><html><head><meta name=viewport content="width=device-width, initial-scale=1"><title>Not found</title></head><body style="font-family: system-ui; padding: 2rem; text-align: center;"><h1>Brokerage not found</h1><p>No brokerage with slug "${escapeHtml(slug)}".</p></body></html>`;
}

function dashboardHtml(s: DashboardSummary): string {
  const trendChart = renderTrendChart(s.trend);
  const aiBadge = s.aiPaused
    ? `<span class="badge badge-paused">Paused${s.aiPausedReason ? ` · ${escapeHtml(s.aiPausedReason)}` : ""}</span>`
    : `<span class="badge badge-active">Active</span>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(s.brokerageName)} · Autometa</title>
<style>
  :root { --bg: #fafafa; --fg: #111; --muted: #6b7280; --card: #fff; --line: #e5e7eb; --green: #10b981; --red: #ef4444; --amber: #f59e0b; --brand: #25d366; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0a0a0a; --fg: #f5f5f5; --muted: #9ca3af; --card: #1a1a1a; --line: #262626; }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  .container { max-width: 720px; margin: 0 auto; padding: 1rem; }
  header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem; }
  header h1 { font-size: 1.25rem; margin: 0; }
  header .meta { font-size: 0.875rem; color: var(--muted); }
  .badge { display: inline-block; padding: 0.125rem 0.5rem; border-radius: 999px; font-size: 0.75rem; font-weight: 600; }
  .badge-active { background: var(--green); color: white; }
  .badge-paused { background: var(--amber); color: white; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; margin: 1rem 0; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1rem; }
  .card .label { font-size: 0.75rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.25rem; }
  .card .value { font-size: 1.75rem; font-weight: 700; line-height: 1; }
  .card .sub { font-size: 0.75rem; color: var(--muted); margin-top: 0.25rem; }
  .leak-card { grid-column: span 2; }
  .leak-card .value { color: ${(s.leakRatePercent ?? 0) > 30 ? "var(--red)" : (s.leakRatePercent ?? 0) > 15 ? "var(--amber)" : "var(--green)"}; }
  .trend { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1rem; }
  .trend h2 { font-size: 0.875rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 0.5rem 0; }
  .trend-row { display: flex; align-items: end; gap: 4px; height: 80px; margin: 0.5rem 0; }
  .bar { flex: 1; background: var(--brand); border-radius: 4px 4px 0 0; min-height: 2px; }
  .bar.empty { background: var(--line); }
  .trend-labels { display: flex; gap: 4px; font-size: 0.625rem; color: var(--muted); }
  .trend-labels span { flex: 1; text-align: center; }
  footer { margin-top: 2rem; padding-top: 1rem; border-top: 1px solid var(--line); font-size: 0.75rem; color: var(--muted); text-align: center; }
</style>
</head>
<body>
<div class="container">
  <header>
    <div>
      <h1>${escapeHtml(s.brokerageName)}</h1>
      <div class="meta">${s.reportDate}</div>
    </div>
    <div>${aiBadge}</div>
  </header>

  <div class="grid">
    <div class="card leak-card">
      <div class="label">Leak rate (last reported)</div>
      <div class="value">${s.leakRatePercent != null ? `${s.leakRatePercent}%` : "—"}</div>
      <div class="sub">${s.leakEventsCount} leak events</div>
    </div>
    <div class="card">
      <div class="label">Leads today</div>
      <div class="value">${s.leadsReceived}</div>
      <div class="sub">${s.leadsQualified} qualified</div>
    </div>
    <div class="card">
      <div class="label">Viewings today</div>
      <div class="value">${s.viewingsProposed}</div>
      <div class="sub">${s.viewingsConfirmed} confirmed</div>
    </div>
    <div class="card">
      <div class="label">Escalations</div>
      <div class="value">${s.escalations}</div>
      <div class="sub">handed to humans</div>
    </div>
    <div class="card">
      <div class="label">AI cost today</div>
      <div class="value">$${s.costTodayUsd.toFixed(2)}</div>
      <div class="sub">$${s.costYesterdayUsd.toFixed(2)} yesterday</div>
    </div>
  </div>

  <div class="trend">
    <h2>Leak rate · last 14 days</h2>
    ${trendChart}
  </div>

  <footer>
    Autometa AI · Dubai pilot 1 · /dashboard/${escapeHtml(s.brokerageSlug)}
  </footer>
</div>
</body>
</html>`;
}

function renderTrendChart(trend: DashboardSummary["trend"]): string {
  if (trend.length === 0) {
    return `<div style="color: var(--muted); text-align: center; padding: 1.5rem 0;">No reports yet</div>`;
  }
  const max = Math.max(20, ...trend.map((t) => t.leakRate ?? 0));
  const bars = trend
    .map((t) => {
      if (t.leakRate == null) return `<div class="bar empty" style="height:2px"></div>`;
      const h = Math.max(2, Math.round((t.leakRate / max) * 80));
      return `<div class="bar" style="height:${h}px" title="${t.date}: ${t.leakRate}%"></div>`;
    })
    .join("");
  const labels = trend.map((t) => `<span>${t.date.slice(5)}</span>`).join("");
  return `<div class="trend-row">${bars}</div><div class="trend-labels">${labels}</div>`;
}
