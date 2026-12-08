import PQueue from "p-queue";

const DEFAULT_MIN_CONCURRENCY = 1;
const DEFAULT_MAX_CONCURRENCY = 10;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampConcurrency(value: unknown, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(DEFAULT_MIN_CONCURRENCY, Math.min(DEFAULT_MAX_CONCURRENCY, Math.floor(num)));
}

export interface SearchRateLimiterOptions {
  defaultConcurrency?: number;
  minSiteIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface SearchRateLimiterStats {
  globalConcurrency: number;
  activeSites: number;
  pendingGlobal: number;
  sizeGlobal: number;
}

export interface SearchRateLimiter {
  schedule<T>(siteId: string, task: () => Promise<T>, options?: { concurrency?: number }): Promise<T>;
  getStats(): SearchRateLimiterStats;
}

/**
 * Coordinates all extension search requests (UI and MCP) through a single
 * global queue while serializing per-site traffic and spacing consecutive
 * requests to the same tracker.
 */
export function createSearchRateLimiter(options: SearchRateLimiterOptions = {}): SearchRateLimiter {
  const defaultConcurrency = clampConcurrency(options.defaultConcurrency ?? 3, 3);
  const minSiteIntervalMs = Math.max(0, options.minSiteIntervalMs ?? 350);
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());

  const globalQueue = new PQueue({ concurrency: defaultConcurrency });
  const siteTails = new Map<string, Promise<unknown>>();
  const lastSiteRunAt = new Map<string, number>();

  function schedule<T>(siteId: string, task: () => Promise<T>, scheduleOptions?: { concurrency?: number }): Promise<T> {
    const prevTail = siteTails.get(siteId) ?? Promise.resolve();

    const runForSite = async (): Promise<T> => {
      await prevTail.catch(() => undefined);

      if (minSiteIntervalMs > 0) {
        const lastFinished = lastSiteRunAt.get(siteId) ?? 0;
        if (lastFinished > 0) {
          const waitMs = minSiteIntervalMs - (now() - lastFinished);
          if (waitMs > 0) {
            await sleep(waitMs);
          }
        }
      }

      if (scheduleOptions?.concurrency !== undefined) {
        const nextConcurrency = clampConcurrency(scheduleOptions.concurrency, defaultConcurrency);
        if (globalQueue.concurrency !== nextConcurrency) {
          globalQueue.concurrency = nextConcurrency;
        }
      }

      // Enqueue into the global queue only after the site's own serial lock and
      // cooldown gap have elapsed so one site never starves other sites' slots.
      return (await globalQueue.add(async () => {
        try {
          return await task();
        } finally {
          lastSiteRunAt.set(siteId, now());
        }
      })) as T;
    };

    const taskPromise = runForSite();
    const nextTail = taskPromise
      .catch(() => undefined)
      .finally(() => {
        if (siteTails.get(siteId) === nextTail) {
          siteTails.delete(siteId);
        }
      });
    siteTails.set(siteId, nextTail);
    return taskPromise;
  }

  function getStats(): SearchRateLimiterStats {
    return {
      globalConcurrency: globalQueue.concurrency,
      activeSites: siteTails.size,
      pendingGlobal: globalQueue.pending,
      sizeGlobal: globalQueue.size,
    };
  }

  return { schedule, getStats };
}

export interface SignInGateOptions {
  concurrency?: number;
  minGapMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface SignInGate {
  run<T>(siteId: string, task: () => Promise<T>): Promise<T>;
  getInFlightSiteIds(): string[];
}

/**
 * Deduplicates concurrent sign-in requests for the same site across UI, MCP,
 * and background alarms while throttling concurrent dispatches across sites.
 */
export function createSignInGate(options: SignInGateOptions = {}): SignInGate {
  const concurrency = clampConcurrency(options.concurrency ?? 2, 2);
  const minGapMs = Math.max(0, options.minGapMs ?? 400);
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());

  const globalQueue = new PQueue({ concurrency });
  const inFlight = new Map<string, Promise<unknown>>();
  let lastDispatchAt = 0;

  function run<T>(siteId: string, task: () => Promise<T>): Promise<T> {
    const existing = inFlight.get(siteId);
    if (existing) {
      return existing as Promise<T>;
    }

    const promise = (globalQueue.add(async () => {
      if (minGapMs > 0 && lastDispatchAt > 0) {
        const waitMs = minGapMs - (now() - lastDispatchAt);
        if (waitMs > 0) {
          await sleep(waitMs);
        }
      }
      lastDispatchAt = now();
      return await task();
    }) as Promise<T>).finally(() => {
      if (inFlight.get(siteId) === promise) {
        inFlight.delete(siteId);
      }
    });

    inFlight.set(siteId, promise);
    return promise;
  }

  function getInFlightSiteIds(): string[] {
    return [...inFlight.keys()];
  }

  return { run, getInFlightSiteIds };
}

export const siteSearchLimiter = createSearchRateLimiter();
export const siteSignInGate = createSignInGate();
