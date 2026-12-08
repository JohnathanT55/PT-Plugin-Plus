import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  createSearchRateLimiter,
  createSignInGate,
} from "../../app/src/entries/offscreen/utils/siteRateLimiter.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 1. Per-site search serialization even when global concurrency > 1
{
  let now = 1000;
  const sleepCalls: number[] = [];
  const limiter = createSearchRateLimiter({
    defaultConcurrency: 4,
    minSiteIntervalMs: 350,
    now: () => now,
    sleep: async (ms) => {
      sleepCalls.push(ms);
      now += ms;
    },
  });

  const events: string[] = [];
  const firstGate = deferred();
  const secondGate = deferred();

  const p1 = limiter.schedule("siteA", async () => {
    events.push("A1:start");
    await firstGate.promise;
    events.push("A1:end");
    return "r1";
  });
  const p2 = limiter.schedule("siteA", async () => {
    events.push("A2:start");
    await secondGate.promise;
    events.push("A2:end");
    return "r2";
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ["A1:start"], "second request to the same site must wait until the first completes");

  firstGate.resolve();
  await new Promise((r) => setTimeout(r, 10));
  secondGate.resolve();

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, "r1");
  assert.equal(r2, "r2");
  assert.deepEqual(events, ["A1:start", "A1:end", "A2:start", "A2:end"]);
  assert.deepEqual(sleepCalls, [350], "per-site minimum interval is enforced between consecutive calls");
  assert.equal(limiter.getStats().activeSites, 0, "per-site tail map cleans up after completion");
}

// 2. No head-of-line starvation: 3 queued tasks for siteA do not block siteB and siteC
{
  let now = 5000;
  const limiter = createSearchRateLimiter({
    defaultConcurrency: 3,
    minSiteIntervalMs: 0,
    now: () => now,
    sleep: async () => {},
  });

  const gateA1 = deferred();
  const gateB1 = deferred();
  const gateC1 = deferred();
  const started: string[] = [];

  const a1 = limiter.schedule("siteA", async () => {
    started.push("A1");
    await gateA1.promise;
  });
  const a2 = limiter.schedule("siteA", async () => {
    started.push("A2");
  });
  const a3 = limiter.schedule("siteA", async () => {
    started.push("A3");
  });
  const b1 = limiter.schedule("siteB", async () => {
    started.push("B1");
    await gateB1.promise;
  });
  const c1 = limiter.schedule("siteC", async () => {
    started.push("C1");
    await gateC1.promise;
  });

  await new Promise((r) => setTimeout(r, 15));
  assert(started.includes("A1") && started.includes("B1") && started.includes("C1"), "other sites use remaining global slots immediately");
  assert(!started.includes("A2") && !started.includes("A3"), "additional siteA entries remain queued behind A1");

  gateA1.resolve();
  gateB1.resolve();
  gateC1.resolve();
  await Promise.all([a1, a2, a3, b1, c1]);
}

// 3. Dynamic concurrency adjustment respects updated queueConcurrency
{
  const limiter = createSearchRateLimiter({ defaultConcurrency: 2, minSiteIntervalMs: 0 });
  await limiter.schedule("siteX", async () => "ok", { concurrency: 5 });
  assert.equal(limiter.getStats().globalConcurrency, 5);
  await limiter.schedule("siteX", async () => "ok", { concurrency: 99 });
  assert.equal(limiter.getStats().globalConcurrency, 10, "global concurrency clamps at upper bound 10");
}

// 4. Sign-in gate deduplicates concurrent calls for the same siteId across callers
{
  let now = 10_000;
  const gate = createSignInGate({
    concurrency: 2,
    minGapMs: 400,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });

  let execCount = 0;
  const release = deferred<string>();
  const c1 = gate.run("hdsky", async () => {
    execCount += 1;
    return await release.promise;
  });
  const c2 = gate.run("hdsky", async () => {
    execCount += 1;
    return "should-not-run";
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(gate.getInFlightSiteIds(), ["hdsky"]);
  release.resolve("signed");
  const [res1, res2] = await Promise.all([c1, c2]);
  assert.equal(res1, "signed");
  assert.equal(res2, "signed");
  assert.equal(execCount, 1, "concurrent UI/MCP/alarm sign-ins for the same site collapse into one HTTP execution");
  assert.deepEqual(gate.getInFlightSiteIds(), []);

  // Subsequent run after completion executes normally
  const res3 = await gate.run("hdsky", async () => {
    execCount += 1;
    return "second-run";
  });
  assert.equal(res3, "second-run");
  assert.equal(execCount, 2);
}

// 5. Offscreen search.ts and site.ts wiring check
{
  const searchSource = readFileSync("app/src/entries/offscreen/utils/search.ts", "utf8");
  const siteSource = readFileSync("app/src/entries/offscreen/utils/site.ts", "utf8");
  assert(searchSource.includes("siteSearchLimiter.schedule("), "offscreen search routes requests through siteSearchLimiter");
  assert(siteSource.includes("siteSignInGate.run("), "offscreen sign-in routes requests through siteSignInGate");
}

console.log("Site search & sign-in rate limiter tests passed: per-site serialization, anti-starvation, spacing, and sign-in dedup.");
