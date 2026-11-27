import assert from "node:assert/strict";
import { createUserDataRefreshController } from "../../app/src/entries/offscreen/utils/mcpUserDataRefresh.ts";
import type { IMcpUserDataRefreshProgress } from "../../app/src/entries/shared/mcpUserDataRefreshProgress.ts";

type Result = { status: "success" | "failed"; value?: number };
let clock = 1_000;
let next = 0;
const deferred = new Map<string, { resolve: (value: Result) => void }>();
const executed: string[] = [];
const presentations: IMcpUserDataRefreshProgress[] = [];
const controller = createUserDataRefreshController<Result>({
  now: () => clock,
  createJobId: () => `job-${++next}`,
  ttlMs: 100,
  execute: (siteId) => {
    executed.push(siteId);
    return new Promise((resolve) => deferred.set(siteId, { resolve }));
  },
  isSuccess: (result) => result.status === "success",
  project: async (_siteId, result) => result.value,
  errorMessage: () => "sanitized",
  onProgress: (data) => presentations.push(data),
});

const first = controller.start({ siteIds: ["a", "a", "b", "c"], skipReasons: { c: "offline" } });
assert.equal(first.jobId, "job-1");
assert.deepEqual(
  first.items.map((item) => [item.siteId, item.status]),
  [
    ["a", "running"],
    ["b", "queued"],
    ["c", "skipped"],
  ],
);

await Promise.resolve();
let progress = controller.status(first.jobId)!;
assert.equal(progress.status, "running");
assert.deepEqual(
  progress.items.map((item) => [item.siteId, item.status]),
  [
    ["a", "running"],
    ["b", "queued"],
    ["c", "skipped"],
  ],
);

const busy = controller.start({ siteIds: ["other"] });
assert.equal(busy.status, "busy", "only one active batch is allowed");
assert.equal(busy.jobId, first.jobId);

const cancelled = controller.cancel(first.jobId)!;
assert.equal(cancelled.items.find((item) => item.siteId === "b")?.status, "cancelled");
assert.equal(cancelled.items.find((item) => item.siteId === "c")?.status, "skipped");
assert.equal(executed.join(","), "a", "cancellation does not start queued items");

deferred.get("a")!.resolve({ status: "success", value: 42 });
await new Promise((resolve) => setTimeout(resolve, 0));
progress = controller.status(first.jobId)!;
assert.equal(progress.status, "partial");
assert.equal(progress.successCount, 1);
assert.equal(progress.cancelledCount, 1);
assert.equal(progress.items.find((item) => item.siteId === "a")?.result, 42);
assert.deepEqual(presentations.at(-1)?.items, [
  { siteId: "a", status: "success" },
  { siteId: "b", status: "cancelled" },
  { siteId: "c", status: "skipped" },
], "presentation is limited to status and never exposes raw results");

const second = controller.start({ siteIds: ["d", "e"] });
assert.equal(presentations.at(-1)?.jobId, second.jobId);
controller.cancel(first.jobId);
assert.equal(presentations.at(-1)?.jobId, second.jobId, "older jobs cannot overwrite presentation of a new job");
await Promise.resolve();
deferred.get("d")!.resolve({ status: "failed" });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(controller.status(second.jobId)!.failedCount, 1);
assert.equal(
  controller.status(second.jobId)!.items.find((item) => item.siteId === "d")?.error,
  "site refresh did not succeed",
);
deferred.get("e")!.resolve({ status: "success", value: 7 });
await new Promise((resolve) => setTimeout(resolve, 0));

const skippedOnly = controller.start({ siteIds: ["offline"], skipReasons: { offline: "offline" } });
assert.equal(
  skippedOnly.status,
  "completed",
  "a batch with only skipped sites is completed with an explicit skip count",
);
assert.equal(skippedOnly.skippedCount, 1);

clock += 1_001;
assert.equal(controller.status(first.jobId), undefined, "completed jobs expire after their TTL");
assert.equal(controller.status(second.jobId), undefined, "failed jobs expire after their TTL");

console.log("MCP user-data refresh batch scheduler tests passed.");
