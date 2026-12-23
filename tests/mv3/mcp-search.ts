import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMcpSearchCapabilities } from "../../app/src/entries/offscreen/utils/mcpSearchCapabilities.ts";
import { resolveSearchSolution } from "../../app/src/entries/shared/searchPlan.ts";
import { EResultParseStatus } from "../../app/src/packages/site/types/base.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";
import { compareSearchValues, matchesSearchFilters, sortSearchRows } from "../../app/src/entries/shared/searchView.ts";
import { buildReseedDownloadTorrent, resolveReseedTorrentId } from "../../app/src/entries/shared/reseedTorrent.ts";

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  for (let i = 0; i < 150 && !check(); i++) await sleep(2);
  assert(check(), "asynchronous work completes");
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}
const metadata = () => ({
  defaultDownloader: { id: "qb-fixture", folder: "/seed-root", tags: "" },
  downloaders: { "qb-fixture": { id: "qb-fixture", name: "Fixture downloader", enabled: true } },
  sites: { alpha: { allowSearch: true }, beta: { allowSearch: true }, offline: { isOffline: true }, disabled: { allowSearch: false }, dead: {} },
  solutions: {
    movies: { id: "movies", name: "Movies", enabled: true, solutions: [{ id: "default", siteId: "alpha", searchEntries: {} }] },
    disabledPlan: { id: "disabledPlan", enabled: false, name: "Disabled", solutions: [] },
    custom: { id: "custom", enabled: true, name: "Custom", solutions: [{ id: "category", siteId: "alpha", searchEntries: { category: { requestConfig: { params: { cat: 100 } } } } }] },
  },
  defaultSolutionId: "movies",
});
const readSite = async (id: string): Promise<any> => ({ id, name: id, isDead: id === "dead", searchEntry: { default: {}, inactive: { enabled: false } } });
const fixture = (id: number, title: string, seeders: number, size = 5 * 2 ** 30) => ({
  id, title, seeders, size, site: "alpha", tags: [{ name: "中字" }], subTitle: "S01 2020", time: id * 1000,
  url: "https://fixture.invalid/details/1", link: "https://fixture.invalid/download?passkey=do-not-export", username: "do-not-export",
});

{
  const rows = [
    { title: "Alpha", site: "zeta", time: 100, seeders: 5, leechers: 2, completed: 8, status: "seeding", tags: [{ name: "中字" }] },
    { title: "Beta", site: "alpha", time: 200, seeders: 20, leechers: 0, completed: 80, status: "completed", tags: ["Remux"] },
    { title: "Unknown", site: "beta", seeders: 10, status: "unknown", tags: [] },
  ];
  const filtered = rows.filter((row) => matchesSearchFilters(row, {
    statuses: ["seeding", "completed"], minTime: 100, maxTime: 200,
    minSeeders: 5, maxSeeders: 20, minLeechers: 0, maxLeechers: 2,
    minCompleted: 8, maxCompleted: 80, tags: ["remux"],
  }));
  assert.deepEqual(filtered.map(({ title }) => title), ["Beta"], "status, inclusive time and numeric ranges, and case-insensitive tags compose conjunctively");
  assert.equal(matchesSearchFilters(rows[2], { statuses: ["unknown"] }), true, "missing status is treated as displayed unknown");
  assert.equal(matchesSearchFilters(rows[2], { maxTime: 300 }), false, "missing numeric data cannot satisfy a configured bound");
  assert.equal(matchesSearchFilters(rows[0], { minTime: 100, maxTime: 100 }), true, "time bounds include both endpoints");
  assert.deepEqual(sortSearchRows(rows, { field: "title", direction: "asc" }).map(({ title }) => title), ["Alpha", "Beta", "Unknown"]);
  assert.deepEqual(sortSearchRows(rows, { field: "time", direction: "desc" }).map(({ title }) => title), ["Beta", "Alpha", "Unknown"], "missing sort values stay last for descending sorts");
  assert.equal(compareSearchValues(undefined, 1, "desc"), 1);
  assert.equal(compareSearchValues(1, undefined, "asc"), -1);
}

function createHarness(options: Record<string, unknown> = {}, search?: (input: any) => Promise<unknown>, verify?: (torrent: any) => Promise<unknown> | unknown) {
  const calls: Array<{ type: string; data: any }> = [];
  const stored = metadata() as ReturnType<typeof metadata> & { snapshots: Record<string, any> };
  (stored as any).snapshots = {};
  const confirmationStore = new McpConfirmationStore({ createToken: () => `confirmation-${calls.length}` });
  const snapshotBodies = new Map<string, any>();
  const reseedTasks = new Map<string, any>();
  let clock = 100;
  let id = 0;
  const registry = createMcpSearchCapabilities(async (type, data) => {
    calls.push({ type, data });
    if (type === "getExtStorage") return data === "metadata" ? stored : { searchEntity: { queueConcurrency: 1, treatTTQueryAsImdbSearch: true, forceImdbIdMatchFilter: true } };
    if (type === "getSiteSearchResult") return search ? search(data) : { status: EResultParseStatus.success, data: [fixture(1, "Film BluRay 1080p", 5), fixture(2, "Film BluRay 2160p", 10), fixture(3, "Film WEB-DL 1080p", 15)] };
    if (type === "getTorrentInfoForVerification") return verify ? await verify(data) : { infoHash: "fixture-hash-private", name: "same-content", length: 100, files: [{ path: "folder/video.mkv", length: 100 }] };
    if (type === "queryMovieSuggestions") return { items: [
      { site: "douban", id: "1234567", title: "Same Title", year: "2020", searchTerm: "douban|1234567", sourceUrl: "https://fixture.invalid/secret" },
      { site: "douban", id: "1234568", title: "Same Title", year: "2022", searchTerm: "douban|1234568" },
    ], failed: false };
    if (type === "getMovieSuggestionDetails") return { item: { ...(data as any).item, imdbId: "tt1234567", searchTerm: "imdb|tt1234567" } };
    if (type === "getMovieEntity") return { entity: { ids: { imdb: "tt1234567", douban: "1234567" }, title: { value: "Same Title", source: "douban" }, ratings: { imdb: { source: "imdb", score: 8, scale: 10, url: "https://fixture.invalid/secret" } }, poster: { value: "https://fixture.invalid/poster" } }, providers: { imdb: { provider: "imdb", state: "success", errorMessage: "cookie=secret" } } };
    if (type === "getSocialRecommendations") return { hasFailedSources: true, items: [
      { id: "321", site: "douban", category: "movie", title: "Recommended Film", titles: ["Recommended Film"], sourceUrl: "https://fixture.invalid/recommendation", releaseYear: "2026", summary: "safe summary", ratingScore: 8.2, ratingCount: 100 },
      { id: "654", site: "bangumi", category: "anime", title: "Recommended Anime", titles: ["Recommended Anime"], sourceUrl: "https://fixture.invalid/anime", releaseYear: "2025" },
    ] };
    if (type === "openOptionsPage") return true;
    if (type === "executePtpCommand") {
      if ((data as any).command === "reseed.create") {
        const task = (data as any).input.task;
        assert.match((data as any).input.expectedTargetRevision, /^[a-f0-9]{64}$/);
        reseedTasks.set(task.id, task);
        return { status: "executed" };
      }
      assert.equal((data as any).command, "snapshots.create");
      const { snapshotId, name, data: snapshotData } = (data as any).input;
      assert.equal(snapshotData.mcpSource, undefined, "transient MCP search references are not stored in snapshots");
      assert.equal(snapshotData.searchResult.some((item: any) => item.resultRef !== undefined || item.mcpResultRef !== undefined), false, "transient result refs are omitted from snapshot rows");
      snapshotBodies.set(snapshotId, snapshotData);
      stored.snapshots[snapshotId] = { id: snapshotId, name, createdAt: snapshotData.endAt, recordCount: snapshotData.searchResult.length };
      return { status: "executed", snapshotId, createdAt: snapshotData.endAt, recordCount: snapshotData.searchResult.length };
    }
    throw new Error(`Unexpected message ${type}`);
  }, { now: () => clock, createId: () => `fixture-job-${++id}`, readSite, confirmationStore, ...options });
  return {
    calls, stored, registry, advance: (ms: number) => { clock += ms; },
    async call(name: string, input: any = {}, request?: any): Promise<any> {
      const handler = registry.handlers.get(name as any);
      assert(handler, `registered ${name}`);
      return handler(input, request);
    },
    confirmationStore,
    snapshotBodies,
    reseedTasks,
  };
}

{
  const stored = metadata() as any;
  const definition = { searchEntry: { default: { enabled: true, requestConfigTransformer: () => ({}) } } } as any;
  stored.sites.alpha.merge = { searchEntry: { default: { enabled: false } } };
  const plan = await resolveSearchSolution(stored, async () => definition, "default");
  assert.equal(plan?.id, "movies");
  assert.deepEqual(plan?.solutions[0].searchEntries.default, { id: "default", enabled: false });
  assert.equal(definition.searchEntry.default.enabled, true, "plan expansion never mutates static site definitions");
  assert.equal(typeof definition.searchEntry.default.requestConfigTransformer, "function");
  assert.deepEqual(stored.solutions.movies.solutions[0].searchEntries, {}, "saved plan stays unchanged");
  assert.equal(await resolveSearchSolution(stored, readSite, "missing"), undefined);
  const all = await resolveSearchSolution(stored, readSite, "all");
  assert.deepEqual(all?.solutions.map((item) => item.siteId), ["alpha", "beta"]);
}

{
  const h = createHarness();
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  const paused = await h.call("ptpp.search.pause", { jobId: started.jobId });
  assert.equal(paused.paused, true, "search queue can be paused before site requests drain");
  const resumed = await h.call("ptpp.search.resume", { jobId: started.jobId });
  assert.equal(resumed.paused, false, "search queue can resume without restarting the job");
  assert.equal(started.solutionId, "movies", "search uses configured default plan, not all sites");
  let status: any;
  await until(() => h.calls.some((call) => call.type === "getSiteSearchResult"));
  await sleep();
  status = await h.call("ptpp.search.status", { jobId: started.jobId });
  assert.equal(status.status, "completed");
  assert.equal(status.totalEntries, 1, "disabled search entries are skipped");
  assert.equal(status.completedEntries, 1);
  assert.equal(h.calls.filter((call) => call.type === "getSiteSearchResult").length, 1);
  const first = await h.call("ptpp.search.results", { jobId: started.jobId, limit: 1 });
  assert.equal(first.items[0].seeders, 15);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.total, 3);
  assert(!JSON.stringify(first).includes("fixture.invalid"));
  assert(!JSON.stringify(first).includes("do-not-export"));
  assert.deepEqual(first.items[0].tags, ["中字"], "tag names retain useful semantics without arbitrary nested data");
  const selected = await h.call("ptpp.search.results", { jobId: started.jobId, filters: { source: "蓝光", resolution: "1080p" } });
  assert.equal(selected.items.length, 1);
  assert.equal(selected.items[0].id, 1);
  const repeated = await h.call("ptpp.search.results", { jobId: started.jobId });
  assert.deepEqual(repeated.items, selected.items, "follow-up reads preserve filters and result references");
  const reset = await h.call("ptpp.search.results", { jobId: started.jobId, filters: {}, sort: { field: "size", direction: "asc" } });
  assert.equal(reset.total, 3);
  assert.equal(h.calls.filter((call) => call.type === "getSiteSearchResult").length, 1, "filter/sort/pages never requery trackers");
  const retried = await h.call("ptpp.search.retry", { jobId: started.jobId, failedOnly: false });
  assert.equal(retried.status, "restarted");
  assert.notEqual(retried.job.jobId, started.jobId, "retry creates an isolated search job");
  await assert.rejects(h.call("ptpp.search.results", { jobId: started.jobId, limit: 100 }), /range/);
  await assert.rejects(h.call("ptpp.search.start", { keyword: "Film", arbitraryScript: "ignored?" }), /Unsupported/);
  await assert.rejects(h.call("ptpp.search.start", { keyword: "Film", siteIds: ["not-configured"] }), /not configured/);
  await assert.rejects(h.call("ptpp.search.start", { keyword: "Film", solutionId: "disabledPlan" }), /disabled/);
  await assert.rejects(h.call("ptpp.search.start", { keyword: "Film", siteIds: ["offline"] }), /No enabled/);
  const staged = await h.call("ptpp.search.present", { jobId: started.jobId, filters: { source: "蓝光" }, sort: { field: "size", direction: "desc" } });
  assert.equal(staged.status, "opened");
  assert.ok(staged.presentationId);
  assert.ok(h.calls.some((call) => call.type === "openOptionsPage" && call.data?.reuseExisting === true), "present search in the existing PTPP page to preserve the AI tab session");
  assert(!JSON.stringify(staged).includes("fixture.invalid"), "presentation response keeps raw links inside the extension");
  const internal = await h.registry.consumePresentation!(staged.presentationId);
  assert.equal((internal as any).searchResult.length, 2, "presentation applies the requested filter internally");
  assert.equal((internal as any).searchResult[0].link, "https://fixture.invalid/download?passkey=do-not-export");
  assert.equal((internal as any).searchResult[0].solutionKey, "alpha|$|default");
  for (const row of (internal as any).searchResult) {
    assert.equal(row.resultRef, reset.items.find((item: { id: number }) => item.id === row.id).resultRef, "presentation keeps the public download reference after filter and sort");
  }
  assert.equal((internal as any).searchPlan["alpha|$|default"].status, EResultParseStatus.success);
  assert.deepEqual(await h.registry.consumePresentation!(staged.presentationId), { status: "expired" }, "presentation token is one-time");

  await h.call("ptpp.search.results", { jobId: started.jobId, filters: { source: "蓝光", resolution: "1080p" } });
  const snapshotProposal = await h.call("ptpp.snapshots.create", { jobId: started.jobId, name: "Fixture search snapshot" });
  const snapshotDescriptor = h.registry.descriptors.find(({ id }) => id === "ptpp.snapshots.create");
  assert.equal(snapshotDescriptor?.kind, "action");
  assert.equal(snapshotDescriptor?.confirmation, "required");
  assert.equal(snapshotProposal.status, "confirmation_required", "snapshot creation requires explicit approval");
  assert.equal(h.calls.filter((call) => call.type === "executePtpCommand").length, 0, "proposal does not persist before confirmation");
  assert.equal(snapshotProposal.diff[1].after, 1, "confirmation count matches the active filtered results");
  const snapshotToken = h.confirmationStore.approve(snapshotProposal.confirmationId);
  assert.ok(snapshotToken);
  const snapshotCreated = await h.call(
    "ptpp.snapshots.create",
    { jobId: started.jobId, name: "Fixture search snapshot" },
    { confirmationToken: snapshotToken },
  );
  assert.equal(snapshotCreated.status, "executed");
  assert.equal(snapshotCreated.snapshot.recordCount, 1);
  assert.equal(h.stored.snapshots[snapshotCreated.snapshot.id].name, "Fixture search snapshot", "metadata is saved via the shared snapshot command");
  const snapshotBody = h.snapshotBodies.get(snapshotCreated.snapshot.id);
  assert.equal(snapshotBody.searchResult.length, 1);
  assert.equal(snapshotBody.searchResult[0].link, "https://fixture.invalid/download?passkey=do-not-export", "full snapshot content stays inside the extension command/storage boundary");
  assert(!JSON.stringify(snapshotCreated).includes("fixture.invalid"), "snapshot action response never returns torrent links");
  const replay = await h.call("ptpp.snapshots.create", { jobId: started.jobId, name: "Fixture search snapshot" }, { confirmationToken: snapshotToken });
  assert.equal(replay.status, "confirmation_required", "consumed confirmation cannot repeat the snapshot write");
  assert.equal(h.calls.filter((call) => call.type === "executePtpCommand").length, 1, "replaying approval does not create a second snapshot");
}

{
  let instanceJobId: string | undefined;
  let resolveStatus: "found" | "not_open" | "ambiguous" | "conflict" = "found";
  let applyStatus: "applied" | "not_open" | "conflict" | "timeout" = "applied";
  let targetFilters: any = {};
  const appliedPatches: any[] = [];
  const view = {
    resolve(input: { instanceId?: string; jobId?: string }) {
      if (resolveStatus !== "found") return { status: resolveStatus } as const;
      if (input.instanceId && input.instanceId !== "search-view-1") return { status: "not_open" } as const;
      if (input.jobId && input.jobId !== instanceJobId) return { status: "conflict" } as const;
      return { status: "found", target: {
        instanceId: "search-view-1", jobId: instanceJobId, filters: targetFilters,
        state: { route: "SearchEntity", visible: true, jobId: instanceJobId, sortBy: [{ key: "time", order: "desc" }] },
      } } as const;
    },
    async apply(_target: any, patch: any) {
      appliedPatches.push(patch);
      if (applyStatus === "applied" && patch.filters !== undefined) targetFilters = patch.filters;
      return { status: applyStatus, instanceId: "search-view-1" } as const;
    },
  };
  const h = createHarness({ view });
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  instanceJobId = started.jobId;
  await until(() => h.calls.some((call) => call.type === "getSiteSearchResult"));
  await sleep();
  const filtered = await h.call("ptpp.search.filter", { jobId: started.jobId, instanceId: "search-view-1", filters: { statuses: ["unknown"], minTime: 1_000, maxTime: 3_000 } });
  assert.equal(filtered.status, "applied");
  const filterPatch = appliedPatches.at(-1);
  assert.equal(filterPatch.sort, undefined, "filter action does not replace the page's current UI sort state");
  assert.deepEqual(filterPatch.presentation.sort, { field: "time", direction: "desc" }, "filtered presentation follows the target's effective sort");
  assert.deepEqual(filterPatch.presentation.searchResult.map((row: any) => row.id), [3, 2, 1], "filter recomputes a bounded presentation from the complete stored job");
  assert.equal(filterPatch.presentation.jobTruncated, false);
  assert.deepEqual((await h.call("ptpp.search.results", { jobId: started.jobId })).filters, { statuses: ["unknown"], minTime: 1_000, maxTime: 3_000 }, "standalone job filters update only after page acknowledgement");

  const cleared = await h.call("ptpp.search.filter", { jobId: started.jobId, filters: {} });
  assert.equal(cleared.status, "applied");
  assert.deepEqual(appliedPatches.at(-1).filters, {}, "empty filters explicitly clear filtering");
  assert.equal(appliedPatches.at(-1).presentation.searchResult.length, 3);

  const beforeConflict = (await h.call("ptpp.search.status", { jobId: started.jobId })).filters;
  applyStatus = "conflict";
  const conflict = await h.call("ptpp.search.filter", { jobId: started.jobId, filters: { minSeeders: 100 } });
  assert.equal(conflict.status, "conflict");
  assert.deepEqual((await h.call("ptpp.search.status", { jobId: started.jobId })).filters, beforeConflict, "failed page apply never mutates standalone job filters");

  applyStatus = "applied";
  const display = await h.call("ptpp.search.display", { jobId: started.jobId, columns: [], sort: { field: "size", direction: "asc" }, page: 2, itemsPerPage: 25 });
  assert.equal(display.status, "applied");
  const displayPatch = appliedPatches.at(-1);
  assert.deepEqual(displayPatch.columns, ["site", "title", "action"], "empty column selection retains mandatory identifying/action columns");
  assert.equal(displayPatch.page, 2);
  assert.equal(displayPatch.itemsPerPage, 25);
  assert.deepEqual(displayPatch.presentation.filters, targetFilters, "sort-only presentation preserves target-local filters");
  assert.deepEqual((await h.call("ptpp.search.status", { jobId: started.jobId })).sort, { field: "size", direction: "asc" });

  const patchCount = appliedPatches.length;
  resolveStatus = "ambiguous";
  assert.equal((await h.call("ptpp.search.filter", { jobId: started.jobId, filters: { minSeeders: 1 } })).status, "ambiguous");
  assert.equal((await h.call("ptpp.search.display", { columns: ["title"] })).status, "ambiguous");
  assert.equal(appliedPatches.length, patchCount, "ambiguous target never receives a page mutation");
  resolveStatus = "not_open";
  const jobOnly = await h.call("ptpp.search.filter", { jobId: started.jobId, filters: { maxSeeders: 10 } });
  assert.equal(jobOnly.status, "job_only", "explicit job filtering remains useful with no matching open page");
  assert.equal((await h.call("ptpp.search.display", { jobId: started.jobId, columns: ["title"] })).status, "not_open", "display controls never navigate or mutate a different page");
  await assert.rejects(h.call("ptpp.search.display", { columns: ["invalid"] }), /Unsupported/);
  await assert.rejects(h.call("ptpp.search.display", { itemsPerPage: 100 }), /Unsupported/);
  await assert.rejects(h.call("ptpp.search.filter", { jobId: started.jobId, filters: { minTime: 100, maxTime: 10 } }), /exceeds/);
  await assert.rejects(h.call("ptpp.search.filter", { jobId: started.jobId, filters: { minTime: 10.5 } }), /range/);
  await assert.rejects(h.call("ptpp.search.filter", { jobId: started.jobId, filters: { statuses: ["invented"] } }), /statuses/);
}

{
  const pending = deferred<any>();
  const h = createHarness({}, async (input) => input.siteId === "alpha" ? pending.promise : { status: EResultParseStatus.needLogin, data: [] });
  const started = await h.call("ptpp.search.start", { keyword: "Film", solutionId: "all" });
  await sleep();
  assert.equal(h.calls.filter((call) => call.type === "getSiteSearchResult").length, 1, "respects configured concurrency");
  pending.resolve({ status: EResultParseStatus.success, data: [fixture(1, "Film", 3)] });
  await sleep();
  const result = await h.call("ptpp.search.results", { jobId: started.jobId });
  assert.equal(result.status, "partial");
  assert.equal(result.failureCount, 1);
  assert.equal(result.failures[0].status, "needLogin", "parse failures are not misreported as empty success");
  assert.equal(result.total, 1);
  const proposal = await h.call("ptpp.snapshots.create", { jobId: started.jobId, name: "Partial fixture" });
  assert.equal(proposal.status, "confirmation_required", "non-empty partial results can be saved");
  const failedRetry = await h.call("ptpp.search.retry", { jobId: started.jobId, failedOnly: true });
  assert.equal(failedRetry.status, "restarted");
  assert.equal(failedRetry.scope, "failed");
  assert.notEqual(failedRetry.job.jobId, started.jobId);
}

{
  const pending = deferred<any>();
  const h = createHarness({}, () => pending.promise);
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  await sleep();
  await assert.rejects(h.call("ptpp.snapshots.create", { jobId: started.jobId, name: "Running fixture" }), /still running/);
  const staged = await h.call("ptpp.search.present", { jobId: started.jobId });
  assert.equal(staged.status, "staged", "presentation can open before a slow site search finishes");
  assert.deepEqual(await h.registry.consumePresentation!(staged.presentationId), { status: "pending" });
  pending.resolve({ status: EResultParseStatus.success, data: [fixture(9, "Late Film", 2)] });
  for (let i = 0; i < 150; i++) {
    if ((await h.call("ptpp.search.status", { jobId: started.jobId })).status !== "running") break;
    await sleep(2);
  }
  const presented = await h.registry.consumePresentation!(staged.presentationId);
  assert.equal((presented as any).searchResult[0].title, "Late Film");
}

{
  const pending = deferred<any>();
  const h = createHarness({}, () => pending.promise);
  const first = await h.call("ptpp.search.start", { keyword: "First" });
  const second = await h.call("ptpp.search.start", { keyword: "Second" });
  await sleep();
  assert.equal(h.calls.filter((call) => call.type === "getSiteSearchResult").length, 1, "concurrency limit is shared by multiple jobs");
  await h.call("ptpp.search.cancel", { jobId: second.jobId });
  pending.resolve({ status: EResultParseStatus.noResults, data: [] });
  await sleep();
  assert.equal((await h.call("ptpp.search.status", { jobId: first.jobId })).status, "completed");
  assert.equal(h.calls.filter((call) => call.type === "getSiteSearchResult").length, 1, "cancelled job waiting on the shared queue does not contact its site");
}

{
  const pending = deferred<any>();
  const h = createHarness({}, async () => pending.promise);
  const started = await h.call("ptpp.search.start", { keyword: "Film", solutionId: "all" });
  await sleep();
  const cancelled = await h.call("ptpp.search.cancel", { jobId: started.jobId });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.inFlightMayComplete, true);
  await assert.rejects(h.call("ptpp.snapshots.create", { jobId: started.jobId, name: "Cancelled fixture" }), /Only completed or partially completed/);
  pending.resolve({ status: EResultParseStatus.success, data: [fixture(1, "Late result", 20)] });
  await sleep();
  assert.equal(h.calls.filter((call) => call.type === "getSiteSearchResult").length, 1, "cancel prevents queued sites from starting");
  assert.equal((await h.call("ptpp.search.results", { jobId: started.jobId })).total, 0, "late in-flight results are discarded");
}

{
  const h = createHarness({}, async () => ({ status: EResultParseStatus.noResults, data: [] }));
  const started = await h.call("ptpp.search.start", { keyword: "No results" });
  await sleep();
  await assert.rejects(h.call("ptpp.snapshots.create", { jobId: started.jobId, name: "Empty fixture" }), /Cannot save an empty/);
  assert.equal(h.calls.filter((call) => call.type === "executePtpCommand").length, 0, "empty searches are never persisted");
}

{
  const h = createHarness();
  const started = await h.call("ptpp.search.start", { keyword: "Filtered empty" });
  await sleep();
  await h.call("ptpp.search.results", { jobId: started.jobId, filters: { text: "not present in any title" } });
  await assert.rejects(h.call("ptpp.snapshots.create", { jobId: started.jobId, name: "Filtered empty fixture" }), /empty filtered search/);
  assert.equal(h.confirmationStore.list().length, 0, "empty filtered results are rejected before generating an approval prompt");
  assert.equal(h.calls.filter((call) => call.type === "executePtpCommand").length, 0);
}

{
  const metadataStoreSource = readFileSync("app/src/entries/options/stores/metadata.ts", "utf8");
  const snapshotSaveMethod = metadataStoreSource.match(/async saveSearchSnapshotData\(name: string\) \{[\s\S]*?\r?\n    \},\r?\n\s+async editSearchSnapshotDataName/)?.[0];
  assert(snapshotSaveMethod, "snapshot UI action remains present");
  assert.doesNotMatch(snapshotSaveMethod, /this\.snapshots|\$save\(/, "UI leaves snapshot metadata persistence to the shared command");
}

{
  // Two assistant-triggered searches may overlap.  Their one-time
  // presentations must remain bound to their own job, even when the second
  // search is presented before the first token is consumed.
  const requests = new Map<string, ReturnType<typeof deferred<any>>>();
  const h = createHarness({}, async (input) => {
    const request = requests.get(String(input.keyword));
    if (!request) throw new Error(`missing fixture request for ${String(input.keyword)}`);
    return await request.promise;
  });
  const firstRequest = deferred<any>();
  const secondRequest = deferred<any>();
  requests.set("First", firstRequest);
  requests.set("Second", secondRequest);
  const first = await h.call("ptpp.search.start", { keyword: "First" });
  const second = await h.call("ptpp.search.start", { keyword: "Second" });
  const firstPresentation = await h.call("ptpp.search.present", { jobId: first.jobId });
  const secondPresentation = await h.call("ptpp.search.present", { jobId: second.jobId });
  assert.equal(firstPresentation.status, "staged");
  assert.equal(secondPresentation.status, "staged");
  assert.notEqual(firstPresentation.presentationId, secondPresentation.presentationId, "overlapping searches receive distinct presentation tokens");
  firstRequest.resolve({ status: EResultParseStatus.success, data: [fixture(11, "First result", 1)] });
  secondRequest.resolve({ status: EResultParseStatus.success, data: [fixture(12, "Second result", 2)] });
  for (let i = 0; i < 150; i++) {
    const firstStatus = await h.call("ptpp.search.status", { jobId: first.jobId });
    const secondStatus = await h.call("ptpp.search.status", { jobId: second.jobId });
    if (firstStatus.status !== "running" && secondStatus.status !== "running") break;
    await sleep(2);
  }
  const firstPayload = await h.registry.consumePresentation!(firstPresentation.presentationId);
  const secondPayload = await h.registry.consumePresentation!(secondPresentation.presentationId);
  assert.equal((firstPayload as any).searchResult[0].title, "First result", "first presentation remains bound to first job");
  assert.equal((secondPayload as any).searchResult[0].title, "Second result", "second presentation remains bound to second job");
  assert.deepEqual(await h.registry.consumePresentation!(firstPresentation.presentationId), { status: "expired" }, "first token remains one-time after overlapping presentation");
  assert.deepEqual(await h.registry.consumePresentation!(secondPresentation.presentationId), { status: "expired" }, "second token remains one-time after overlapping presentation");
}

{
  const pending = deferred<any>();
  const h = createHarness({ requestTimeoutMs: 5 }, () => pending.promise);
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  await sleep(15);
  const result = await h.call("ptpp.search.results", { jobId: started.jobId });
  assert.equal(result.status, "failed");
  assert.equal(result.failures[0].status, "timeout");
  pending.resolve({ status: EResultParseStatus.success, data: [fixture(1, "Late result", 10)] });
  await sleep();
  assert.equal((await h.call("ptpp.search.results", { jobId: started.jobId })).total, 0);
}

{
  const h = createHarness({ ttlMs: 100, maxJobs: 1, maxResults: 1 });
  const first = await h.call("ptpp.search.start", { keyword: "Film" });
  await sleep();
  const result = await h.call("ptpp.search.results", { jobId: first.jobId });
  assert.equal(result.total, 1);
  assert.equal(result.truncated, true, "bounded result storage reports truncation explicitly");
  const second = await h.call("ptpp.search.start", { keyword: "Different film" });
  await sleep();
  await assert.rejects(h.call("ptpp.search.status", { jobId: first.jobId }), /expired/);
  h.advance(101);
  await assert.rejects(h.call("ptpp.search.status", { jobId: second.jobId }), /expired/);
  await assert.rejects(h.call("ptpp.snapshots.create", { jobId: second.jobId, name: "Expired fixture" }), /expired/);
}

{
  const h = createHarness({ maxPresentationResults: 2 });
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  await sleep();
  const staged = await h.call("ptpp.search.present", { jobId: started.jobId });
  const presented = await h.registry.consumePresentation!(staged.presentationId);
  assert.equal((presented as any).totalResults, 3);
  assert.equal((presented as any).presentationTruncated, true);
  assert.equal((presented as any).searchResult.length, 2);
}

{
  const h = createHarness({}, async () => ({ status: EResultParseStatus.success, data: [
    { ...fixture(1, "Matched Film", 5), ext_imdb: "tt1234567" }, { ...fixture(2, "Other Film", 5), ext_imdb: "tt7654321" },
    { ...fixture(1, "Duplicate", 10), ext_imdb: "tt1234567" },
  ] }));
  const started = await h.call("ptpp.search.start", { keyword: "tt1234567", solutionId: "custom" });
  await sleep();
  const call = h.calls.find((item) => item.type === "getSiteSearchResult")!;
  assert.equal(call.data.keyword, "imdb|tt1234567");
  assert.deepEqual(call.data.searchEntry.requestConfig.params, { cat: 100 }, "saved search categories reuse the native search entry");
  assert.equal((await h.call("ptpp.search.results", { jobId: started.jobId })).total, 1, "deduplicates and honors IMDb match setting");
}

{
  const h = createHarness({ ttlMs: 100 });
  const plans = await h.call("ptpp.search.plans");
  assert.equal(plans.items[0].siteCount, 1, "default plan reports its actual scope");
  assert.equal(plans.items[1].siteCount, 2, "all excludes offline/disabled/dead sites");
  assert(!plans.items.some((item: any) => item.id === "disabledPlan"));
  const result = await h.call("ptpp.movies.search", { query: "Same Title" });
  assert.equal(result.ambiguous, true);
  assert.equal(result.items[0].year, "2020");
  assert(!JSON.stringify(result).includes("fixture.invalid"));
  const details = await h.call("ptpp.movies.get", { candidateRef: result.items[0].candidateRef });
  assert.equal(details.ids.imdb, "tt1234567");
  assert.equal(details.details.title.value, "Same Title");
  assert.equal(details.ratings[0].score, 8);
  assert(!JSON.stringify(details).includes("secret"));
  assert(!JSON.stringify(details).includes("fixture.invalid"));
  const refreshedDetails = await h.call("ptpp.movies.get", { candidateRef: result.items[0].candidateRef, refresh: true, providers: ["omdb"] });
  assert.equal(refreshedDetails.stale, false);
  const movieRefreshCall = h.calls.filter((call) => call.type === "getMovieEntity").at(-1)!;
  assert.deepEqual(movieRefreshCall.data.forceProviders, ["omdb"]);
  assert.equal(movieRefreshCall.data.allowStale, false);
  const recommendations = await h.call("ptpp.movies.recommendations", { category: "movie", count: 1 });
  assert.equal(recommendations.items.length, 1);
  assert.equal(recommendations.items[0].title, "Recommended Film");
  assert.equal(recommendations.items[0].category, "movie");
  assert(!JSON.stringify(recommendations).includes("fixture.invalid"));
  await h.call("ptpp.movies.recommendations", { flush: true, category: "anime" });
  await assert.rejects(h.call("ptpp.movies.get", { imdbId: "tt1234567", doubanId: "1234567" }), /Choose/);
  await assert.rejects(h.call("ptpp.movies.get", { imdbId: "anything" }), /Invalid/);
  h.advance(101);
  await assert.rejects(h.call("ptpp.movies.get", { candidateRef: result.items[0].candidateRef }), /expired/);
}

{
  const h = createHarness();
  const recommendations = await h.call("ptpp.movies.recommendations", { category: "movie", count: 5 });
  assert.equal(recommendations.items.length, 1);
  assert.equal(recommendations.items[0].title, "Recommended Film");
  assert.equal(recommendations.items[0].candidateRef.length > 0, true);
  assert.equal(recommendations.items[0].sourceUrl, undefined, "recommendation source URLs stay local");
  assert.equal(recommendations.hasFailedSources, true);
  const refreshed = await h.call("ptpp.movies.recommendations", { flush: true, category: "anime" });
  assert.equal(refreshed.items.length, 1);
  assert.equal(refreshed.refreshed, true);
  assert.equal(h.calls.filter((call) => call.type === "getSocialRecommendations").length, 2);
}

{
  // A selected movie candidate binds one tracker search to the exact local
  // suggestion. The candidate lookup must not call the provider a second time,
  // and the identity must survive presentation.
  const h = createHarness({ ttlMs: 100 });
  const suggestions = await h.call("ptpp.movies.search", { query: "Same Title", count: 2 });
  const candidateRef = suggestions.items[0].candidateRef;
  h.advance(50);
  const providerCallsBefore = h.calls.filter((call) => call.type === "queryMovieSuggestions").length;
  const started = await h.call("ptpp.search.start", { candidateRef });
  assert.equal(h.calls.filter((call) => call.type === "queryMovieSuggestions").length, providerCallsBefore, "candidate binding does not repeat movie lookup");
  await until(() => h.calls.some((call) => call.type === "getSiteSearchResult"));
  const trackerRequest = h.calls.find((call) => call.type === "getSiteSearchResult")!;
  assert.equal(trackerRequest.data.keyword, "douban|1234567");
  const staged = await h.call("ptpp.search.present", { jobId: started.jobId });
  for (let i = 0; i < 150; i++) {
    if ((await h.call("ptpp.search.status", { jobId: started.jobId })).status !== "running") break;
    await sleep(2);
  }
  const presented = await h.registry.consumePresentation!(staged.presentationId) as any;
  assert.equal(presented.movieIdentity.ids.douban, "1234567");
  assert.equal(presented.movieIdentity.boundSearchTerm, "douban|1234567");
  await assert.rejects(h.call("ptpp.search.start", { keyword: "Film", candidateRef }), /exactly one/);
  const callsBeforeInvalid = h.calls.length;
  await assert.rejects(h.call("ptpp.search.start", { candidateRef: "missing-candidate" }), /expired or not found/);
  assert.equal(h.calls.length, callsBeforeInvalid, "invalid candidate is rejected before metadata or tracker requests");
  h.advance(51);
  await assert.rejects(h.call("ptpp.search.start", { candidateRef }), /expired or not found/);
  const retried = await h.call("ptpp.search.retry", { jobId: started.jobId });
  assert.equal(retried.job.keyword, "douban|1234567");
  const retryPresentation = await h.call("ptpp.search.present", { jobId: retried.job.jobId });
  for (let i = 0; i < 150; i++) {
    if ((await h.call("ptpp.search.status", { jobId: retried.job.jobId })).status !== "running") break;
    await sleep(2);
  }
  const retriedPayload = await h.registry.consumePresentation!(retryPresentation.presentationId) as any;
  assert.deepEqual(retriedPayload.movieIdentity, presented.movieIdentity, "retry preserves the selected identity after its candidate reference expires");
}

{
  const h = createHarness();
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  await until(() => h.calls.some((call) => call.type === "getSiteSearchResult"));
  await sleep();
  const input = { jobId: started.jobId, resultRefs: [`${started.jobId}:1`, `${started.jobId}:2`] };
  const verified = await h.call("ptpp.reseed.verify", input);
  assert.equal(verified.status, "verified", JSON.stringify(verified));
  assert.equal(verified.verifiedCount, 2);
  assert.equal(verified.failedCount, 0);
  assert.equal(verified.targetReady, true);
  assert(!JSON.stringify(verified).includes("fixture.invalid"));
  assert(!JSON.stringify(verified).includes("fixture-hash-private"));
  assert(!JSON.stringify(verified).includes("seed-root"));
  assert(!JSON.stringify(verified).includes("Film BluRay"));
  const verificationFetches = h.calls.filter((call) => call.type === "getTorrentInfoForVerification").length;
  const malformedRefs = await h.call("ptpp.reseed.verify", { jobId: started.jobId, resultRefs: [`${started.jobId}:1`, `${started.jobId}:01`] });
  assert.equal(malformedRefs.status, "not_ready");
  assert.deepEqual(malformedRefs.reasons, { result_not_found: 1 });
  assert.equal(h.calls.filter((call) => call.type === "getTorrentInfoForVerification").length, verificationFetches, "invalid refs are rejected before tracker fetches");
  await assert.rejects(h.call("ptpp.reseed.verify", { ...input, resultRefs: [input.resultRefs[0], input.resultRefs[0]] }), /must be unique/);
  await assert.rejects(h.call("ptpp.reseed.verify", { jobId: started.jobId, resultRefs: [`${started.jobId}:1`] }), /2 to 10/);
  await assert.rejects(h.call("ptpp.reseed.verify", { jobId: started.jobId, resultRefs: Array.from({ length: 11 }, (_, index) => `${started.jobId}:${index + 1}`) }), /2 to 10/);

  const descriptor = h.registry.descriptors.find(({ id }) => id === "ptpp.reseed.create");
  assert.equal(descriptor?.kind, "action");
  assert.equal(descriptor?.confirmation, "required");
  const proposal = await h.call("ptpp.reseed.create", input);
  assert.equal(proposal.status, "confirmation_required");
  assert.equal(proposal.verifiedCount, 2);
  assert.equal(h.reseedTasks.size, 0, "task is not persisted before approval");
  assert(!JSON.stringify(proposal).includes("fixture.invalid"));
  assert(!JSON.stringify(proposal).includes("fixture-hash-private"));
  assert(!JSON.stringify(proposal).includes("seed-root"));
  const approved = h.confirmationStore.approve(proposal.confirmationId);
  const created = await h.call("ptpp.reseed.create", input, { confirmationToken: approved });
  assert.equal(created.status, "executed");
  assert.ok(created.taskId);
  assert.equal(created.createdCount, 2);
  assert.equal(h.reseedTasks.size, 1);
  const task = [...h.reseedTasks.values()][0];
  assert.equal(task.id, created.taskId);
  assert.equal(task.downloadOptions.downloaderId, "qb-fixture");
  assert.equal(task.downloadOptions.savePath, "/seed-root");
  assert.deepEqual(
    task.items.map((item: any) => buildReseedDownloadTorrent(item).id),
    [1, 2],
    "reseed tasks keep the original site IDs through dispatch",
  );
  const dispatched = buildReseedDownloadTorrent(task.items[0]);
  assert.equal(dispatched.url, fixture(1, "", 0).url);
  assert.equal(dispatched.link, fixture(1, "", 0).link);
  assert.deepEqual(task.items.map((item: any) => item.title), ["Film BluRay 1080p", "Film BluRay 2160p"]);
  const replay = await h.call("ptpp.reseed.create", input, { confirmationToken: approved });
  assert.notEqual(replay.status, "executed");
  assert.equal(h.reseedTasks.size, 1, "an old approval cannot create another task");
  assert.equal(h.calls.filter((call) => call.type === "executePtpCommand" && call.data.command === "reseed.create").length, 1);
}

{
  const legacyItem = {
    site: "hdsky",
    title: "Fixture",
    size: 100,
    link: "https://fixture.invalid/details.php?id=283473&hit=1",
    url: "https://fixture.invalid/download.php?id=99",
  };
  const torrent = buildReseedDownloadTorrent(legacyItem);
  assert.equal(torrent.id, "283473", "recover old reseed IDs from the detail link only");
  assert.equal(torrent.url, legacyItem.link);
  assert.equal(torrent.link, legacyItem.url);
  for (const id of [0, 123, "00123", "opaque-id"]) {
    assert.equal(buildReseedDownloadTorrent({ ...legacyItem, id }).id, id, "preserve stored IDs and their types");
  }
  assert.equal(resolveReseedTorrentId("unknown", legacyItem.link), "283473");
  for (const link of [
    "",
    "invalid",
    legacyItem.url,
    "https://fixture.invalid/details.php?id=1&id=2",
    "https://fixture.invalid/details.php?id=invalid",
    "ftp://fixture.invalid/details.php?id=123",
  ]) {
    assert.equal(buildReseedDownloadTorrent({ ...legacyItem, link }).id, undefined);
  }
}

{
  const files = [{ path: "folder/main.mkv", length: 80 }, { path: "folder/extra.mkv", length: 20 }];
  const h = createHarness({}, undefined, async (torrent) => ({
    infoHash: `different-hash-${torrent.id}`,
    name: "folder",
    length: 100,
    files: torrent.id === 2 ? [...files].reverse() : files,
  }));
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  await until(() => h.calls.some((call) => call.type === "getSiteSearchResult"));
  await sleep();
  const result = await h.call("ptpp.reseed.verify", { jobId: started.jobId, resultRefs: [`${started.jobId}:1`, `${started.jobId}:2`] });
  assert.equal(result.status, "verified", "different hashes can still match identical unordered file manifests");
  assert.equal(result.verifiedCount, 2);
}

{
  const h = createHarness({}, undefined, async (torrent) => {
    if (torrent.id === 2) return { infoHash: "different-private-hash", name: "different", length: 200, files: [{ path: "other.mkv", length: 200 }] };
    return { infoHash: "base-private-hash", name: "base", length: 100, files: [{ path: "base.mkv", length: 100 }] };
  });
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  await until(() => h.calls.some((call) => call.type === "getSiteSearchResult"));
  await sleep();
  const input = { jobId: started.jobId, resultRefs: [`${started.jobId}:1`, `${started.jobId}:2`] };
  const result = await h.call("ptpp.reseed.verify", input);
  assert.equal(result.status, "not_ready");
  assert.equal(result.verifiedCount, 1);
  assert.deepEqual(result.reasons, { torrent_mismatch: 1 });
  const action = await h.call("ptpp.reseed.create", input);
  assert.equal(action.status, "not_ready");
  assert.equal(h.reseedTasks.size, 0, "mismatched torrents cannot be forced into a task");
  assert.equal(h.calls.filter((call) => call.type === "executePtpCommand" && call.data.command === "reseed.create").length, 0);
}

{
  const h = createHarness();
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  await until(() => h.calls.some((call) => call.type === "getSiteSearchResult"));
  await sleep();
  const input = { jobId: started.jobId, resultRefs: [`${started.jobId}:1`, `${started.jobId}:2`] };
  const proposal = await h.call("ptpp.reseed.create", input);
  h.stored.defaultDownloader.folder = "/changed-after-confirmation";
  const token = h.confirmationStore.approve(proposal.confirmationId);
  const conflicted = await h.call("ptpp.reseed.create", input, { confirmationToken: token });
  assert.equal(conflicted.status, "conflict", "changed download target invalidates the approved immutable plan");
  assert.equal(h.reseedTasks.size, 0);
}

{
  let verificationCount = 0;
  const h = createHarness({}, undefined, async (torrent) => {
    verificationCount++;
    if (verificationCount > 2 && torrent.id === 2) {
      return { infoHash: "changed-private-hash", name: "changed", length: 200, files: [{ path: "changed.mkv", length: 200 }] };
    }
    return { infoHash: "stable-private-hash", name: "same-content", length: 100, files: [{ path: "folder/video.mkv", length: 100 }] };
  });
  const started = await h.call("ptpp.search.start", { keyword: "Film" });
  await until(() => h.calls.some((call) => call.type === "getSiteSearchResult"));
  await sleep();
  const input = { jobId: started.jobId, resultRefs: [`${started.jobId}:1`, `${started.jobId}:2`] };
  const proposal = await h.call("ptpp.reseed.create", input);
  const token = h.confirmationStore.approve(proposal.confirmationId);
  const conflicted = await h.call("ptpp.reseed.create", input, { confirmationToken: token });
  assert.equal(conflicted.status, "conflict", "a torrent that changes after confirmation must stop task creation");
  assert.equal(h.reseedTasks.size, 0);
}

console.log("MCP search workflow tests passed: shared plans, movie identity, bounded async jobs, filtering, failures, reseed verification/confirmation and privacy.");
