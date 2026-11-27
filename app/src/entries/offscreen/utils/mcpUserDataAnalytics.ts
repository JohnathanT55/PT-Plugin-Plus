/** Pure, browser-independent projections used by the MCP user-data handlers. */
export const mcpHistoryMetricFields = [
  "totalTraffic",
  "downloaded",
  "uploaded",
  "ratio",
  "seeding",
  "seedingSize",
  "seedingTime",
  "averageSeedingTime",
  "bonus",
  "seedingBonus",
  "bonusPerHour",
  "seedingBonusPerHour",
  "uploads",
  "leeching",
  "snatches",
  "posts",
  "adoptions",
  "hnrUnsatisfied",
  "hnrPreWarning",
] as const;
export type McpHistoryMetric = (typeof mcpHistoryMetricFields)[number];

export function resolveHistoryMetric(input: unknown, fallback: McpHistoryMetric) {
  if (input === undefined) return fallback;
  if (typeof input !== "string" || !(mcpHistoryMetricFields as readonly string[]).includes(input)) {
    throw new Error("metric must be one of the supported history metrics");
  }
  return input as (typeof mcpHistoryMetricFields)[number];
}

type HistoryRecord = Record<string, unknown>;
export type McpHistoryRow = { date: string; siteId: string; statistics: Record<string, unknown> };

export type McpChartPage = {
  items: McpHistoryRow[];
  total: number;
  offset: number;
  limit: number;
  nextOffset?: number;
};

/** Build the bounded, renderer-agnostic payload used by the line chart UI. */
export function projectTimelineChart(page: McpChartPage, metric: (typeof mcpHistoryMetricFields)[number]) {
  return {
    ...page,
    metric,
    chart: { type: "line" as const, metric, x: "date" as const, seriesKey: "siteId" as const },
    series: page.items.map((row) => ({
      date: row.date,
      siteId: row.siteId,
      value: typeof row.statistics[metric] === "number" ? row.statistics[metric] : null,
    })),
  };
}

/** Build the bounded, renderer-agnostic payload used by the bar chart UI. */
export function projectStatisticChart(
  summary: ReturnType<typeof summarizeHistoryRows>,
  metric: (typeof mcpHistoryMetricFields)[number],
) {
  return {
    ...summary,
    metric,
    chart: { type: "bar" as const, metric, x: "siteId" as const, seriesKey: "value" as const },
    series: Object.entries(summary.bySite).map(([siteId, site]) => ({
      siteId,
      value: typeof site.latestStatistics?.[metric] === "number" ? site.latestStatistics[metric] : null,
    })),
  };
}

function validCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function parseHistoryDate(value: unknown, key: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !validCalendarDate(value))
    throw new Error(`${key} must be a valid YYYY-MM-DD calendar date`);
  return value;
}

export function historyStatistics(raw: unknown): Record<string, unknown> {
  const value = raw && typeof raw === "object" ? (raw as HistoryRecord) : {};
  const statistics: Record<string, unknown> = {};
  if (typeof value.levelName === "string" && value.levelName.trim())
    statistics.level = value.levelName.trim().slice(0, 120);
  else if (typeof value.level === "string" && value.level.trim()) statistics.level = value.level.trim().slice(0, 120);
  for (const field of mcpHistoryMetricFields) {
    const candidate = value[field];
    if (typeof candidate === "number" && Number.isFinite(candidate)) statistics[field] = candidate;
  }
  return statistics;
}

export function projectHistoryRows(store: Record<string, Record<string, unknown>>, input: unknown): McpHistoryRow[] {
  const value = input && typeof input === "object" ? (input as HistoryRecord) : {};
  const hasSiteIds = Object.prototype.hasOwnProperty.call(value, "siteIds");
  if (hasSiteIds && !Array.isArray(value.siteIds)) throw new Error("siteIds must be an array");
  const requested = hasSiteIds
    ? (() => {
        if ((value.siteIds as unknown[]).length > 50) throw new Error("siteIds must contain at most 50 items");
        const invalid = (value.siteIds as unknown[]).some((site) => typeof site !== "string" || !site.trim());
        if (invalid) throw new Error("siteIds must contain non-empty strings");
        return [...new Set((value.siteIds as string[]).map((site) => site.trim()))];
      })()
    : undefined;
  const from = parseHistoryDate(value.from, "from");
  const to = parseHistoryDate(value.to, "to");
  if (from && to && from > to) throw new Error("from must not exceed to");
  // An omitted filter means all sites; an explicit empty array means no sites.
  // Never widen malformed or intentionally empty input to the full store.
  const siteIds = requested === undefined ? Object.keys(store) : requested;
  const rows: McpHistoryRow[] = [];
  for (const siteId of siteIds) {
    const records = store[siteId];
    if (!records || typeof records !== "object") continue;
    for (const [date, raw] of Object.entries(records)) {
      // `latest` and malformed imported keys are snapshots, not dated history.
      if (!validCalendarDate(date) || (from && date < from) || (to && date > to)) continue;
      rows.push({ date, siteId, statistics: historyStatistics(raw) });
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.siteId.localeCompare(b.siteId));
}

export function summarizeHistoryRows(rows: McpHistoryRow[]) {
  // History entries are snapshots, not daily increments.  Summing every row
  // would multiply cumulative upload/download/bonus values and ratios, which
  // produces an answer that looks precise but is numerically wrong.  Use the
  // latest snapshot per site for the aggregate and expose range deltas
  // separately for callers that want to describe change over time.
  const totals: Record<string, number> = {};
  const bySite: Record<
    string,
    {
      count: number;
      firstDate?: string;
      lastDate?: string;
      latestStatistics?: Record<string, unknown>;
      delta?: Record<string, number>;
    }
  > = {};
  const latestRows = new Map<string, McpHistoryRow>();
  const firstRows = new Map<string, McpHistoryRow>();
  for (const row of rows) {
    const site = bySite[row.siteId] ?? { count: 0 };
    site.count += 1;
    const first = firstRows.get(row.siteId);
    if (!first || row.date < first.date) {
      firstRows.set(row.siteId, row);
      site.firstDate = row.date;
    }
    const latest = latestRows.get(row.siteId);
    if (!latest || row.date > latest.date) {
      latestRows.set(row.siteId, row);
      site.lastDate = row.date;
    }
    bySite[row.siteId] = site;
  }
  for (const [siteId, latest] of latestRows) {
    const site = bySite[siteId];
    site.latestStatistics = latest.statistics;
    const first = firstRows.get(siteId);
    if (first && first !== latest) {
      const delta: Record<string, number> = {};
      for (const field of mcpHistoryMetricFields) {
        const start = first.statistics[field];
        const end = latest.statistics[field];
        if (typeof start === "number" && Number.isFinite(start) && typeof end === "number" && Number.isFinite(end)) {
          delta[field] = end - start;
        }
      }
      site.delta = delta;
    }
    for (const field of mcpHistoryMetricFields) {
      const value = latest.statistics[field];
      if (field === "ratio" || field === "averageSeedingTime") continue;
      if (typeof value === "number" && Number.isFinite(value)) totals[field] = (totals[field] ?? 0) + value;
    }
  }
  const downloaded = totals.downloaded;
  const completeTraffic = [...latestRows.values()].every(
    ({ statistics }) =>
      typeof statistics.uploaded === "number" &&
      Number.isFinite(statistics.uploaded) &&
      typeof statistics.downloaded === "number" &&
      Number.isFinite(statistics.downloaded),
  );
  if (
    latestRows.size > 0 &&
    completeTraffic &&
    typeof downloaded === "number" &&
    downloaded > 0 &&
    typeof totals.uploaded === "number"
  ) {
    totals.ratio = totals.uploaded / downloaded;
  }
  return { rowCount: rows.length, siteCount: Object.keys(bySite).length, totals, bySite };
}
