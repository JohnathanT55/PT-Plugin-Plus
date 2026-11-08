import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const runtimeStore = readFileSync("app/src/entries/options/stores/runtime.ts", "utf8");
const runtimeTypes = readFileSync("app/src/entries/shared/types/storages/runtime.ts", "utf8");
const offscreenSearch = readFileSync("app/src/entries/offscreen/utils/search.ts", "utf8");
const movieSuggestions = readFileSync("app/src/entries/offscreen/utils/movieSuggestions.ts", "utf8");
const searchPage = readFileSync("app/src/entries/options/views/Overview/SearchEntity/Index.vue", "utf8");
const searchRunner = readFileSync("app/src/entries/options/views/Overview/SearchEntity/utils/search.ts", "utf8");
const searchRuntimeSession = readFileSync("app/src/entries/shared/searchRuntimeSession.ts", "utf8");

assert(!runtimeStore.includes("storage: sessionStorage"), "ordinary search state must not use DOM sessionStorage");
assert(
  runtimeStore.includes('sessionStorage.removeItem("__ptd_runtime_store")'),
  "upgrades must remove PTD's previously serialized ordinary search",
);
assert(!runtimeStore.includes("sessionStorage.setItem"), "the legacy PTD runtime-storage key must never be written");
assert(runtimeStore.includes("persistWebExt: false"), "runtime state must remain outside extension storage");
assert(runtimeTypes.includes("chrome.storage.session"), "the runtime data contract must state the volatile refresh-recovery boundary");
assert(searchRuntimeSession.includes("chrome?.storage?.session"), "refresh recovery uses Chrome's volatile session area");
assert(searchRuntimeSession.includes("SEARCH_RUNTIME_SESSION_TTL_MS = 30 * 60 * 1000"), "volatile search state expires after 30 minutes");
assert(searchRuntimeSession.includes("SEARCH_RUNTIME_SESSION_MAX_BYTES = 7 * 1024 * 1024"), "volatile search state has a strict quota bound");
assert(searchRuntimeSession.includes("searchRuntimeSessionKey(tabId)"), "recovery is isolated by tab ID");
assert(searchRuntimeSession.includes("SEARCH_RUNTIME_SESSION_TTL_MS"), "stale session state is not restored");

assert(!offscreenSearch.includes("with keyword:"), "search logs must not contain raw keywords");
assert(!offscreenSearch.includes("data: { siteId, keyword, searchEntry }"), "search logs must not attach raw request data");
assert(
  offscreenSearch.includes("data: { snapshotId, recordCount:"),
  "snapshot logs must retain diagnostics without duplicating snapshot contents",
);
assert(
  !offscreenSearch.includes("Snapshot will be add at: ${snapshotId}`, data"),
  "snapshot logs must not contain the full torrent result payload",
);
assert(movieSuggestions.includes("sanitizeMovieProviderError(error)"));
assert(!movieSuggestions.includes("error instanceof Error ? error.message"));
assert(!movieSuggestions.includes("String(error)"), "candidate errors must not retain a query-bearing request URL");

assert(searchPage.includes('void router.replace({ name: "SearchEntity" })'));
assert(
  searchPage.indexOf('void router.replace({ name: "SearchEntity" })') < searchPage.indexOf("void doSearch(searchKey"),
  "the raw search URL must be scrubbed as part of the one-time in-memory handoff",
);
assert(!searchRunner.includes('console.log("Start search with: "'), "console output must not reveal raw search terms");
assert(!searchRunner.includes("searchStatusMsg ??"), "console output must not duplicate provider response messages");
assert(
  searchRunner.includes("await clearCurrentTabSearchRuntimeSession();") &&
    searchRunner.includes("if (!searchRunGuard.isCurrent(runId)) return;"),
  "an older search cannot reset state after a newer search starts while checkpoint cleanup is pending",
);

console.log("Ordinary search memory boundary and redacted diagnostics passed.");
