import {
  projectStatisticChart,
  projectTimelineChart,
  summarizeHistoryRows,
  type McpChartPage,
  type McpHistoryMetric,
} from "./mcpUserDataAnalytics.ts";

export const MCP_CHART_EXPORT_MAX_POINTS = 120;
export const MCP_CHART_EXPORT_MAX_SERIES = 12;
export const MCP_CHART_EXPORT_MAX_BYTES = 8 * 1024 * 1024;
const PNG_MAGIC = "\x89PNG\r\n\x1a\n";

export type TMcpChartExportPayload =
  | {
      chart: { type: "line" };
      metric: McpHistoryMetric;
      series: Array<{ date: string; siteId: string; value: number | null }>;
    }
  | {
      chart: { type: "bar" };
      metric: McpHistoryMetric;
      series: Array<{ siteId: string; value: number | null }>;
    };

export function createChartExportPayload(
  chartType: "line" | "bar",
  metric: McpHistoryMetric,
  rows: McpChartPage["items"],
): TMcpChartExportPayload {
  if (chartType === "line") {
    const page: McpChartPage = { items: rows, total: rows.length, offset: 0, limit: rows.length };
    return projectTimelineChart(page, metric) as TMcpChartExportPayload;
  }
  return projectStatisticChart(summarizeHistoryRows(rows), metric) as TMcpChartExportPayload;
}

export function validateMcpChartExport(payload: TMcpChartExportPayload): void {
  if (!payload || !Array.isArray(payload.series) || payload.series.length === 0) {
    throw new Error("chart has no data to export");
  }
  if (payload.series.length > MCP_CHART_EXPORT_MAX_POINTS) {
    throw new Error(
      `chart export supports at most ${MCP_CHART_EXPORT_MAX_POINTS} data points; narrow the date range or site selection`,
    );
  }
  const siteIds = new Set(payload.series.map((item) => item.siteId));
  if (siteIds.size > MCP_CHART_EXPORT_MAX_SERIES) {
    throw new Error(`chart export supports at most ${MCP_CHART_EXPORT_MAX_SERIES} sites; narrow the site selection`);
  }
  const lineSeries =
    payload.chart.type === "line"
      ? (payload as Extract<TMcpChartExportPayload, { chart: { type: "line" } }>).series
      : undefined;
  if (
    lineSeries?.some((item) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date)) return true;
      const parsed = new Date(`${item.date}T00:00:00Z`);
      return !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== item.date;
    })
  ) {
    throw new Error("chart contains an invalid calendar date");
  }
  if (
    payload.series.some(
      (item) => item.value !== null && (typeof item.value !== "number" || !Number.isFinite(item.value)),
    )
  ) {
    throw new Error("chart contains an invalid numeric value");
  }
}

export function countMcpChartExportPoints(payload: TMcpChartExportPayload): number {
  return payload.series.filter((item) => typeof item.value === "number" && Number.isFinite(item.value)).length;
}

function interpolate(min: number, max: number, ratio: number): number {
  return min * (1 - ratio) + max * ratio;
}

function drawAxes(ctx: CanvasRenderingContext2D, width: number, height: number, min: number, max: number) {
  const left = 84;
  const right = width - 40;
  const top = 84;
  const bottom = height - 112;
  ctx.strokeStyle = "#cbd5e1";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(left, top);
  ctx.lineTo(left, bottom);
  ctx.lineTo(right, bottom);
  ctx.stroke();
  ctx.fillStyle = "#475569";
  ctx.font = "16px sans-serif";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (let tick = 0; tick <= 4; tick += 1) {
    const ratio = 1 - tick / 4;
    const value = interpolate(min, max, ratio);
    const y = top + ((bottom - top) * tick) / 4;
    ctx.strokeStyle = "#e2e8f0";
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.fillText(new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4 }).format(value), left - 12, y);
  }
  return { left, right, top, bottom };
}

export function drawMcpChartPng(canvas: HTMLCanvasElement, payload: TMcpChartExportPayload, title: string): void {
  validateMcpChartExport(payload);
  const width = 1200;
  const height = 720;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("chart canvas is unavailable");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 26px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(title, width / 2, 38, width - 80);
  ctx.font = "18px sans-serif";
  ctx.fillStyle = "#475569";
  ctx.fillText(payload.metric, width / 2, 66, width - 80);

  const numericValues = payload.series.flatMap((item) => (typeof item.value === "number" ? [item.value] : []));
  if (numericValues.length === 0) throw new Error("chart has no numeric values to export");
  const min = Math.min(0, ...numericValues);
  let max = Math.max(0, ...numericValues);
  if (min === max) max = min + 1;
  const valueScale = Math.max(1, Math.abs(min), Math.abs(max));
  const scaledMin = min / valueScale;
  const scaledMax = max / valueScale;
  const area = drawAxes(ctx, width, height, min, max);
  const colors = [
    "#2563eb",
    "#dc2626",
    "#059669",
    "#7c3aed",
    "#ea580c",
    "#0891b2",
    "#be123c",
    "#4d7c0f",
    "#9333ea",
    "#0f766e",
    "#b45309",
    "#475569",
  ];
  const toY = (value: number) => {
    const scaledValue = value / valueScale;
    return area.bottom - ((scaledValue - scaledMin) / (scaledMax - scaledMin)) * (area.bottom - area.top);
  };

  if (payload.chart.type === "line") {
    const linePayload = payload as Extract<TMcpChartExportPayload, { chart: { type: "line" } }>;
    const dates = [...new Set(linePayload.series.map((item) => item.date))].sort();
    const siteIds = [...new Set(linePayload.series.map((item) => item.siteId))].sort();
    const startDate = Date.parse(`${dates[0]}T00:00:00Z`);
    const endDate = Date.parse(`${dates.at(-1)}T00:00:00Z`);
    const dateSpan = endDate - startDate;
    const toX = (date: string) =>
      dateSpan > 0
        ? area.left + ((area.right - area.left) * (Date.parse(`${date}T00:00:00Z`) - startDate)) / dateSpan
        : (area.left + area.right) / 2;
    siteIds.forEach((siteId, seriesIndex) => {
      const color = colors[seriesIndex % colors.length];
      const points = linePayload.series
        .filter((item) => item.siteId === siteId)
        .sort((left, right) => left.date.localeCompare(right.date));
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      let segmentHasPoint = false;
      points.forEach((point) => {
        if (typeof point.value !== "number") {
          segmentHasPoint = false;
          return;
        }
        const x = toX(point.date);
        const y = toY(point.value);
        if (segmentHasPoint) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        segmentHasPoint = true;
        ctx.fillRect(x - 3, y - 3, 6, 6);
      });
      ctx.stroke();
      ctx.textAlign = "left";
      ctx.font = "14px sans-serif";
      ctx.fillText(`Site ${seriesIndex + 1}`, area.right - 100, area.top + 22 + seriesIndex * 20, 96);
    });
    ctx.fillStyle = "#475569";
    ctx.textAlign = "center";
    ctx.font = "13px sans-serif";
    let lastLabelX = Number.NEGATIVE_INFINITY;
    dates.forEach((date, index) => {
      const x = toX(date);
      const isLast = index === dates.length - 1;
      if (!isLast && x - lastLabelX < 100) return;
      ctx.fillText(date, x, area.bottom + 28, Math.max(54, (area.right - area.left) / 8));
      lastLabelX = x;
    });
  } else {
    const series = payload.series;
    const step = (area.right - area.left) / series.length;
    const barWidth = Math.min(52, step * 0.62);
    const zeroY = toY(0);
    series.forEach((item, index) => {
      if (typeof item.value !== "number") return;
      const x = area.left + step * index + (step - barWidth) / 2;
      const valueY = toY(item.value);
      ctx.fillStyle = colors[index % colors.length];
      ctx.fillRect(x, Math.min(valueY, zeroY), barWidth, Math.max(1, Math.abs(zeroY - valueY)));
      ctx.fillStyle = "#475569";
      ctx.font = "13px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(`Site ${index + 1}`, x + barWidth / 2, area.bottom + 30, step - 4);
    });
  }
  ctx.fillStyle = "#64748b";
  ctx.font = "12px sans-serif";
  ctx.textAlign = "right";
  ctx.fillText("PT-Plugin-Plus", width - 24, height - 20);
}

export async function renderMcpChartPng(payload: TMcpChartExportPayload, title: string): Promise<string> {
  if (typeof document === "undefined") throw new Error("local chart rendering is unavailable");
  const canvas = document.createElement("canvas");
  drawMcpChartPng(canvas, payload, title);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("PNG encoding failed"))), "image/png");
  });
  if (blob.size > MCP_CHART_EXPORT_MAX_BYTES) throw new Error("generated PNG exceeds the local export size limit");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

export function decodeMcpChartPng(value: string): Uint8Array {
  if (
    !value ||
    value.length > Math.ceil((MCP_CHART_EXPORT_MAX_BYTES * 4) / 3) + 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error("Invalid local PNG output");
  }
  const binary = atob(value);
  if (binary.length < 8 || binary.length > MCP_CHART_EXPORT_MAX_BYTES || binary.slice(0, 8) !== PNG_MAGIC) {
    throw new Error("Invalid local PNG output");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
