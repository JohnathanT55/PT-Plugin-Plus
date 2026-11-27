import type { IMcpUserDataRefreshProgress, RefreshItemStatus } from "../../shared/mcpUserDataRefreshProgress.ts";

/**
 * Bounded, one-at-a-time user-data refresh batches for MCP.
 * The scheduler is browser independent; callers provide execution, status and
 * clock functions so cancellation and expiry are deterministic in tests.
 */
export type RefreshSkipReason = "disabled" | "offline";
export interface RefreshBatchItem {
  siteId: string;
  status: RefreshItemStatus;
  reason?: string;
  error?: string;
  result?: unknown;
}

export interface RefreshBatchSnapshot {
  jobId: string;
  status: "queued" | "running" | "completed" | "partial" | "failed" | "cancelled" | "busy";
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  totalCount: number;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  cancelledCount: number;
  items: RefreshBatchItem[];
}

export interface RefreshBatchControllerOptions<T> {
  now?: () => number;
  createJobId?: () => string;
  ttlMs?: number;
  maxItems?: number;
  maxHistory?: number;
  execute: (siteId: string) => Promise<T>;
  isSuccess: (result: T) => boolean;
  project?: (siteId: string, result: T) => unknown | Promise<unknown>;
  errorMessage?: (error: unknown) => string;
  onProgress?: (progress: IMcpUserDataRefreshProgress) => void;
}

export interface RefreshBatchStartInput {
  siteIds: string[];
  skipReasons?: Record<string, RefreshSkipReason | undefined>;
}

export interface RefreshBatchController<T> {
  start(input: RefreshBatchStartInput): RefreshBatchSnapshot;
  status(jobId: string): RefreshBatchSnapshot | undefined;
  cancel(jobId: string): RefreshBatchSnapshot | undefined;
}

function defaultJobId() {
  return `user-refresh-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function defaultError(error: unknown) {
  return error instanceof Error && error.message ? error.message.slice(0, 240) : "refresh failed";
}

export function createUserDataRefreshController<T>(
  options: RefreshBatchControllerOptions<T>,
): RefreshBatchController<T> {
  const now = options.now ?? (() => Date.now());
  const ttlMs = Math.max(1_000, Math.floor(options.ttlMs ?? 30 * 60_000));
  const maxItems = Math.max(1, Math.min(50, Math.floor(options.maxItems ?? 50)));
  const maxHistory = Math.max(1, Math.min(32, Math.floor(options.maxHistory ?? 16)));
  const jobs = new Map<string, RefreshBatchSnapshot>();
  let activeJobId: string | undefined;
  let latestJobId: string | undefined;

  const prune = () => {
    const timestamp = now();
    for (const [id, job] of jobs) {
      if (job.expiresAt <= timestamp && id !== activeJobId) jobs.delete(id);
    }
    while (jobs.size > maxHistory) {
      const first = jobs.keys().next().value;
      if (!first || first === activeJobId) break;
      jobs.delete(first);
    }
  };

  const copy = (job: RefreshBatchSnapshot): RefreshBatchSnapshot => ({
    ...job,
    items: job.items.map((item) => ({ ...item })),
  });

  const updateSummary = (job: RefreshBatchSnapshot) => {
    job.successCount = job.items.filter((item) => item.status === "success").length;
    job.failedCount = job.items.filter((item) => item.status === "failed").length;
    job.skippedCount = job.items.filter((item) => item.status === "skipped").length;
    job.cancelledCount = job.items.filter((item) => item.status === "cancelled").length;
    const pending = job.items.some((item) => item.status === "queued" || item.status === "running");
    if (pending) job.status = job.items.some((item) => item.status === "running") ? "running" : "queued";
    else if (job.cancelledCount && !job.successCount && !job.failedCount) job.status = "cancelled";
    else if (job.failedCount) job.status = job.successCount ? "partial" : "failed";
    else if (job.cancelledCount) job.status = job.successCount ? "partial" : "cancelled";
    else if (job.skippedCount) job.status = job.successCount ? "partial" : "completed";
    else job.status = "completed";
    job.updatedAt = now();
    if (job.jobId === latestJobId) {
      options.onProgress?.({
        jobId: job.jobId,
        updatedAt: job.updatedAt,
        expiresAt: job.expiresAt,
        items: job.items.map(({ siteId, status }) => ({ siteId, status })),
      });
    }
  };

  const run = async (job: RefreshBatchSnapshot) => {
    for (const item of job.items) {
      if (item.status !== "queued") continue;
      item.status = "running";
      updateSummary(job);
      try {
        const result = await options.execute(item.siteId);
        if (!options.isSuccess(result)) {
          item.status = "failed";
          item.error = "site refresh did not succeed";
        } else {
          item.status = "success";
          if (options.project) item.result = await options.project(item.siteId, result);
        }
      } catch (error) {
        item.status = "failed";
        item.error = (options.errorMessage ?? defaultError)(error);
      }
      updateSummary(job);
    }
    if (activeJobId === job.jobId) activeJobId = undefined;
    prune();
  };

  return {
    start(input) {
      prune();
      if (activeJobId) {
        const active = jobs.get(activeJobId);
        if (active) return { ...copy(active), status: "busy" };
        activeJobId = undefined;
      }
      const unique = [...new Set(input.siteIds)].slice(0, maxItems);
      const timestamp = now();
      const job: RefreshBatchSnapshot = {
        jobId: (options.createJobId ?? defaultJobId)(),
        status: "queued",
        createdAt: timestamp,
        updatedAt: timestamp,
        expiresAt: timestamp + ttlMs,
        totalCount: unique.length,
        successCount: 0,
        failedCount: 0,
        skippedCount: 0,
        cancelledCount: 0,
        items: unique.map((siteId) => {
          const reason = input.skipReasons?.[siteId];
          return reason ? { siteId, status: "skipped", reason } : { siteId, status: "queued" };
        }),
      };
      jobs.set(job.jobId, job);
      latestJobId = job.jobId;
      updateSummary(job);
      activeJobId = job.items.some((item) => item.status === "queued") ? job.jobId : undefined;
      if (activeJobId) void run(job);
      return copy(job);
    },
    status(jobId) {
      prune();
      const job = jobs.get(jobId);
      return job ? copy(job) : undefined;
    },
    cancel(jobId) {
      prune();
      const job = jobs.get(jobId);
      if (!job) return undefined;
      for (const item of job.items) if (item.status === "queued") item.status = "cancelled";
      updateSummary(job);
      return copy(job);
    },
  };
}
