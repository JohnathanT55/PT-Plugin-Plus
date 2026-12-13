import assert from "node:assert/strict";
import {
  createRuntimeBuildChecker,
  RUNTIME_RELOAD_RETRY_MS,
  parseBuildInfo,
  parseReloadRecord,
  selectReopenUrls,
  shouldReloadForInstalledBuild,
} from "../../app/src/entries/shared/runtimeUpdate.ts";

const now = 1_000_000_000;

assert.equal(shouldReloadForInstalledBuild("2.1.0+a@1", "2.1.0+a@1", undefined, now), false, "same build never reloads");
assert.equal(shouldReloadForInstalledBuild("2.1.0+a@1", "2.1.0+b@2", undefined, now), true, "replaced files reload the extension");
assert.equal(shouldReloadForInstalledBuild("2.1.0+a@1", "2.1.0+a@2", undefined, now), true, "a rebuild at the same commit is detected");
assert.equal(shouldReloadForInstalledBuild("2.1.0+a@1", undefined, undefined, now), false, "unknown installed build never reloads");
assert.equal(shouldReloadForInstalledBuild(undefined, "2.1.0+b@2", undefined, now), false);

const recent = { targetBuildId: "2.1.0+b@2", requestedAt: now - 60_000, reopenUrls: [] };
assert.equal(shouldReloadForInstalledBuild("2.1.0+a@1", "2.1.0+b@2", recent, now), false, "a failed reload is not retried in a loop");
assert.equal(shouldReloadForInstalledBuild("2.1.0+a@1", "2.1.0+b@2", { ...recent, requestedAt: now - RUNTIME_RELOAD_RETRY_MS - 1 }, now), true, "retry after the guard window");
assert.equal(shouldReloadForInstalledBuild("2.1.0+a@1", "2.1.0+c@3", recent, now), true, "a newer target is not blocked by an older attempt");

assert.equal(parseBuildInfo({ version: "2.1.0+a", buildId: "2.1.0+a@1" }), "2.1.0+a@1");
assert.equal(parseBuildInfo({ buildId: "" }), undefined);
assert.equal(parseBuildInfo(null), undefined);
assert.deepEqual(parseReloadRecord({ targetBuildId: "x", requestedAt: 1, reopenUrls: ["a", 2] }), { targetBuildId: "x", requestedAt: 1, reopenUrls: ["a"] });
assert.equal(parseReloadRecord({ targetBuildId: "x" }), undefined);

const options = "chrome-extension://abc/src/entries/options/index.html";
assert.deepEqual(
  selectReopenUrls([
    `${options}#/search-entity?flush=1`,
    "https://example.test/",
    "chrome-extension://abc/src/entries/offscreen/offscreen.html",
    "chrome-extension://other/src/entries/options/index.html#/",
    `${options}#/search-entity?flush=1`,
    undefined,
    `${options}#/settings/backup`,
  ], options),
  [`${options}#/search-entity?flush=1`, `${options}#/settings/backup`],
  "only this extension's options pages are reopened, once each",
);

// An old offscreen document can wake a worker that has already been updated.
for (const oldFirst of [false, true]) {
  let reads = 0;
  let reloads = 0;
  const check = createRuntimeBuildChecker("new", async () => {
    reads++;
    return "new";
  }, async (running, installed) => {
    assert.equal(running, "old");
    assert.equal(installed, "new");
    reloads++;
    return true;
  });
  const results = await Promise.all([check(oldFirst ? "old" : "new"), check(oldFirst ? "new" : "old"), check("old")]);
  assert.deepEqual(results.map((result) => result.reloading), [oldFirst, !oldFirst, true]);
  assert.equal(reads, 1);
  assert.equal(reloads, 1);
  assert.equal((await check()).reloading, false);
  assert.equal(reads, 2, "a later check must read the current build again");
}

console.log("Runtime update detection tests passed.");
