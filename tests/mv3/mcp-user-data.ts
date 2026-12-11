import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

import { projectRegistrationProgress, projectLevelStats } from "../../app/src/entries/shared/mcpRedaction.ts";
import {
  projectHistoryRows,
  summarizeHistoryRows,
  parseHistoryDate,
} from "../../app/src/entries/offscreen/utils/mcpUserDataAnalytics.ts";

const week = 7 * 24 * 60 * 60 * 1_000;
const now = Date.now();

const pending = projectRegistrationProgress("P80W", now - 77 * week, "P3W");
assert.equal(pending.registrationStatus, "incomplete", "a future registration threshold is marked incomplete");
assert.equal(pending.intervalRequirement, "P80W");
assert.equal(pending.intervalRemaining, "P3W");
assert(
  typeof pending.expectedAt === "number" && pending.expectedAt > now,
  "expectedAt is retained as a future timestamp",
);

const pendingFromSeconds = projectRegistrationProgress("P80W", Math.floor((now - 77 * week) / 1_000), "P3W");
assert.equal(pendingFromSeconds.registrationStatus, "incomplete", "legacy Unix-second join dates are normalized");
assert(typeof pendingFromSeconds.expectedAt === "number" && pendingFromSeconds.expectedAt > now);

const sampleJoin = new Date(2024, 0, 1, 12);
const sampleExpected = new Date(sampleJoin);
sampleExpected.setDate(sampleExpected.getDate() + 80 * 7);
const sample = projectRegistrationProgress("P80W", sampleJoin.getTime());
assert.equal(sample.expectedAt, sampleExpected.getTime(), "80 calendar weeks preserve local time across DST");

const unavailable = projectRegistrationProgress("P80W", undefined, "P3W");
assert.equal(unavailable.registrationStatus, "unavailable");
assert.equal(unavailable.intervalRequirement, "P80W");
assert.equal(unavailable.intervalRemaining, undefined, "missing join time must not reuse a guessed gap");
assert(
  !Object.prototype.hasOwnProperty.call(unavailable, "expectedAt"),
  "missing join date never produces a guessed date",
);

const met = projectRegistrationProgress("P80W", now - 81 * week, undefined);
assert.equal(met.registrationStatus, "met", "an elapsed registration threshold is marked met");
assert(typeof met.expectedAt === "number" && met.expectedAt < now);

assert.deepEqual(projectRegistrationProgress(undefined, now), { registrationStatus: "not_required" });
assert.deepEqual(projectRegistrationProgress("P", now), { registrationStatus: "not_required" });
assert.deepEqual(projectRegistrationProgress("PT", now), { registrationStatus: "not_required" });
assert.deepEqual(
  projectLevelStats({
    registrationStatus: "incomplete",
    intervalRequirement: "P80W",
    expectedAt: met.expectedAt,
    trueUploaded: 0,
    trueDownloaded: 0,
    secret: "omit",
  }),
  { registrationStatus: "incomplete", intervalRequirement: "P80W", expectedAt: met.expectedAt },
  "AI-facing user projection omits true traffic while retaining time deficit and estimate",
);

const historyRows = projectHistoryRows(
  {
    fixture: {
      "2026-01-02": { uploaded: 20, trueUploaded: 999, levelName: "User", token: "private" },
      latest: { uploaded: 1000 },
      "2026-02-30": { uploaded: 999 },
    },
    other: { "2026-01-01": { uploaded: 5 } },
  },
  { siteIds: ["fixture", "fixture", "other"], from: "2026-01-01", to: "2026-01-31" },
);
assert.deepEqual(
  historyRows.map((row) => [row.siteId, row.date]),
  [
    ["other", "2026-01-01"],
    ["fixture", "2026-01-02"],
  ],
);
assert.equal("trueUploaded" in historyRows[1].statistics, false, "historical chart projection excludes true traffic");
assert.equal("token" in historyRows[1].statistics, false, "historical chart projection excludes arbitrary fields");
assert.throws(() => parseHistoryDate("2026-02-30", "from"), /calendar date/);
assert.throws(() => projectHistoryRows({}, { from: "2026-02-01", to: "2026-01-01" }), /from must not exceed to/);
assert.throws(() => projectHistoryRows({}, { siteIds: "fixture" }), /siteIds must be an array/);
assert.throws(() => projectHistoryRows({}, { siteIds: [123] }), /non-empty strings/);
assert.throws(() => projectHistoryRows({}, { siteIds: [" "] }), /non-empty strings/);
assert.throws(
  () => projectHistoryRows({}, { siteIds: Array.from({ length: 51 }, (_, index) => `site-${index}`) }),
  /at most 50/,
);
assert.deepEqual(
  projectHistoryRows({ fixture: { "2026-01-01": {} } }, { siteIds: [] }),
  [],
  "explicit empty site filter stays empty",
);
assert.deepEqual(summarizeHistoryRows(historyRows).bySite.fixture, {
  count: 1,
  firstDate: "2026-01-02",
  lastDate: "2026-01-02",
  latestStatistics: { uploaded: 20, level: "User" },
});
const summary = summarizeHistoryRows(
  projectHistoryRows(
    {
      fixture: {
        "2026-01-01": { uploaded: 10, downloaded: 2, ratio: 5 },
        "2026-01-02": { uploaded: 30, downloaded: 3, ratio: 10 },
      },
      other: { "2026-01-02": { uploaded: 20, downloaded: 5, ratio: 4 } },
    },
    {},
  ),
);
assert.equal(summary.totals.uploaded, 50, "statistics use each site's latest snapshot, not cumulative row sums");
assert.equal(summary.totals.downloaded, 8);
assert.equal(summary.totals.ratio, 50 / 8, "aggregate ratio is derived from aggregate traffic");
assert.equal(summary.bySite.fixture.delta?.uploaded, 20, "per-site range delta remains available");
assert.equal(summary.totals.averageSeedingTime, undefined, "average metrics are not added across sites");
const incompleteTraffic = summarizeHistoryRows(
  projectHistoryRows(
    {
      fixture: { "2026-01-01": { uploaded: 10, downloaded: 2 } },
      other: { "2026-01-01": { uploaded: 20 } },
    },
    {},
  ),
);
assert.equal(incompleteTraffic.totals.ratio, undefined, "partial traffic cannot produce a misleading aggregate ratio");

const businessSource = [
  readFileSync("app/src/entries/offscreen/utils/mcpBusinessCapabilities.ts", "utf8"),
  ...readdirSync("app/src/entries/offscreen/utils/mcpBusiness")
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => readFileSync(`app/src/entries/offscreen/utils/mcpBusiness/${f}`, "utf8")),
].join("\n");
assert.match(businessSource, /ptpp\.user_data\.refresh_batch/, "batch refresh capability is registered");
assert.match(businessSource, /ptpp\.user_data\.timeline/, "timeline capability is registered");
assert.match(businessSource, /ptpp\.user_data\.statistic/, "statistic capability is registered");
assert.match(businessSource, /projectHistoryRows/, "history charts use the lightweight scalar projection");
assert.match(
  readFileSync("app/src/entries/offscreen/utils/mcpUserDataAnalytics.ts", "utf8"),
  /mcpHistoryMetricFields/,
  "history charts use explicit safe metrics",
);

console.log("MCP user-data registration projection tests passed.");
