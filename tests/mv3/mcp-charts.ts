import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

import {
  mcpHistoryMetricFields,
  projectHistoryRows,
  projectStatisticChart,
  projectTimelineChart,
  resolveHistoryMetric,
  summarizeHistoryRows,
} from "../../app/src/entries/offscreen/utils/mcpUserDataAnalytics.ts";
import {
  createChartExportPayload,
  countMcpChartExportPoints,
  decodeMcpChartPng,
  drawMcpChartPng,
  MCP_CHART_EXPORT_MAX_POINTS,
  validateMcpChartExport,
} from "../../app/src/entries/offscreen/utils/mcpChartExport.ts";

const history = {
  alpha: {
    "2026-01-01": { uploaded: 10, downloaded: 2, ratio: 5 },
    "2026-01-02": { uploaded: 20, downloaded: 4, ratio: 5 },
  },
  beta: {
    "2026-01-02": { uploaded: 30, downloaded: 10, ratio: 3 },
  },
};
const rows = projectHistoryRows(history, { siteIds: ["alpha", "beta"] });
const page = { items: rows, total: rows.length, offset: 0, limit: 10, nextOffset: rows.length };
const timeline: any = projectTimelineChart(page, "uploaded");
assert.equal(timeline.chart.type, "line");
assert.equal(timeline.metric, "uploaded");
assert.deepEqual(timeline.series, [
  { date: "2026-01-01", siteId: "alpha", value: 10 },
  { date: "2026-01-02", siteId: "alpha", value: 20 },
  { date: "2026-01-02", siteId: "beta", value: 30 },
]);

const summary = summarizeHistoryRows(rows);
const statistic: any = projectStatisticChart(summary, "downloaded");
assert.equal(statistic.chart.type, "bar");
assert.deepEqual(statistic.series, [
  { siteId: "alpha", value: 4 },
  { siteId: "beta", value: 10 },
]);

assert(mcpHistoryMetricFields.includes("uploaded"));
assert(!mcpHistoryMetricFields.includes("privateField" as any), "chart metrics remain allowlisted");
assert.equal(resolveHistoryMetric(undefined, "uploaded"), "uploaded");
assert.throws(() => resolveHistoryMetric("privateField", "uploaded"), /supported history metrics/);

const barPayload = createChartExportPayload("bar", "downloaded", rows);
validateMcpChartExport(barPayload);
assert.equal(
  countMcpChartExportPoints(barPayload),
  2,
  "bar export reports plotted site bars rather than source history row count",
);
const drawCalls: string[] = [];
const lineSegments: Array<["moveTo" | "lineTo", number, number]> = [];
let activeStrokeStyle = "";
const context = {
  beginPath: () => drawCalls.push("begin"),
  set strokeStyle(value: string) {
    activeStrokeStyle = value;
  },
  moveTo: (x: number, y: number) => {
    if (activeStrokeStyle === "#2563eb") lineSegments.push(["moveTo", x, y]);
  },
  lineTo: (x: number, y: number) => {
    if (activeStrokeStyle === "#2563eb") lineSegments.push(["lineTo", x, y]);
  },
  stroke: () => undefined,
  fillRect: () => undefined,
  fillText: (text: string) => drawCalls.push(text),
} as unknown as CanvasRenderingContext2D;
const canvas = {
  width: 0,
  height: 0,
  getContext: () => context,
} as unknown as HTMLCanvasElement;
drawMcpChartPng(canvas, timeline, "User Data Timeline");
assert.equal(canvas.width, 1200);
assert.equal(canvas.height, 720);
assert(
  drawCalls.includes("Site 1") && drawCalls.includes("Site 2"),
  "PNG uses generic local labels rather than untrusted site IDs",
);
assert(!drawCalls.includes("alpha") && !drawCalls.includes("beta"), "raw site IDs never enter PNG text");
const spacedTimeline = createChartExportPayload("line", "uploaded", [
  { date: "2026-01-01", siteId: "legacy-key", statistics: { uploaded: 10 } },
  { date: "2026-01-10", siteId: "legacy-key", statistics: { uploaded: null } },
  { date: "2026-01-31", siteId: "legacy-key", statistics: { uploaded: 20 } },
]);
lineSegments.length = 0;
drawMcpChartPng(canvas, spacedTimeline, "Timeline");
const lineMoves = lineSegments.filter(([kind]) => kind === "moveTo");
assert.equal(lineMoves.length, 2, "an explicit null breaks the line into separate segments");
assert(
  lineSegments.every(([, x, y]) => Number.isFinite(x) && Number.isFinite(y)),
  "all plotted coordinates remain finite",
);
assert(lineMoves[1][1] - lineMoves[0][1] > 700, "line chart spacing follows actual calendar distance");
const extremeValues = createChartExportPayload("line", "uploaded", [
  { date: "2026-01-01", siteId: "legacy-key", statistics: { uploaded: -1e308 } },
  { date: "2026-01-02", siteId: "legacy-key", statistics: { uploaded: 1e308 } },
]);
lineSegments.length = 0;
drawMcpChartPng(canvas, extremeValues, "Extreme values");
assert(
  lineSegments.every(([, x, y]) => Number.isFinite(x) && Number.isFinite(y)),
  "extreme but finite values do not overflow chart coordinates",
);
assert.throws(
  () =>
    validateMcpChartExport({
      ...timeline,
      series: Array.from({ length: MCP_CHART_EXPORT_MAX_POINTS + 1 }, (_, index) => ({
        date: `2026-01-${String(index + 1).padStart(2, "0")}`,
        siteId: "alpha",
        value: index,
      })),
    }),
  /narrow the date range/,
  "large chart ranges are rejected rather than silently truncated",
);
assert.throws(
  () =>
    validateMcpChartExport({
      ...timeline,
      series: Array.from({ length: 13 }, (_, index) => ({ date: "2026-01-01", siteId: `site-${index}`, value: index })),
    }),
  /at most 12 sites/,
  "site count is a strict limit",
);
const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
const pngBase64 = btoa(String.fromCharCode(...pngBytes));
assert.deepEqual([...decodeMcpChartPng(pngBase64)], [...pngBytes]);
assert.throws(() => decodeMcpChartPng(btoa("not png!!")), /Invalid local PNG/);

// The business registry owns input validation and handler registration. Keep a
// source-level assertion here because importing that Vite-only module directly
// in Node would execute browser-only import.meta.glob code.
const businessSource = [
  readFileSync("app/src/entries/offscreen/utils/mcpBusinessCapabilities.ts", "utf8"),
  ...readdirSync("app/src/entries/offscreen/utils/mcpBusiness")
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => readFileSync(`app/src/entries/offscreen/utils/mcpBusiness/${f}`, "utf8")),
].join("\n");
assert.match(businessSource, /handlers\.set\("ptpp\.charts\.timeline"/);
assert.match(businessSource, /handlers\.set\("ptpp\.charts\.statistic"/);
assert.match(businessSource, /handlers\.set\("ptpp\.charts\.export"/);
assert.match(businessSource, /resolveHistoryMetric/);
assert.match(businessSource, /image\/png/);
assert.match(businessSource, /outputRef: output\.ref/);
const filesSource = readFileSync("app/src/entries/offscreen/utils/mcpFileCapabilities.ts", "utf8");
const mutationPipelineSource = readFileSync("app/src/entries/offscreen/utils/mcpMutationPipeline.ts", "utf8");
assert.match(filesSource, /ptpp-user-data-\(\?:timeline\|statistic\)/);
assert.match(filesSource, /decodeMcpChartPng/);
assert.match(filesSource, /executeGuarded/);
assert.match(mutationPipelineSource, /confirmation_required/);

console.log(
  "MCP chart tests passed: bounded line/bar projections, local PNG rendering, outputRef staging, confirmed export and image validation.",
);
