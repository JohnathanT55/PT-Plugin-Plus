import assert from "node:assert/strict";

import {
  SEARCH_RUNTIME_SESSION_MAX_BYTES,
  SEARCH_RUNTIME_SESSION_TTL_MS,
  persistSearchRuntimeSession,
  restoreSearchRuntimeSession,
  searchRuntimeSessionKey,
  type ISearchRuntimeSessionStorage,
} from "../../app/src/entries/shared/searchRuntimeSession.ts";

class MemorySession implements ISearchRuntimeSessionStorage {
  values = new Map<string, unknown>();
  async get(key: string) { return { [key]: this.values.get(key) }; }
  async set(values: Record<string, unknown>) {
    for (const [key, value] of Object.entries(values)) {
      // Chrome storage serializes values at the API boundary. Keep the test
      // storage faithful so proxy-backed arrays cannot masquerade as arrays.
      this.values.set(key, JSON.parse(JSON.stringify(value)));
    }
  }
  async remove(key: string) { this.values.delete(key); }
}

function search(overrides: Record<string, unknown> = {}) {
  return {
    isSearching: false,
    startAt: 100,
    endAt: 200,
    searchKey: "灼眼的夏娜",
    searchPlanKey: "default",
    searchPlan: {
      "audiences|$|default": {
        siteId: "audiences",
        searchEntryName: "default",
        searchEntry: { name: "默认" },
        status: 3,
        count: 1,
      },
      "azusa|$|default": {
        siteId: "azusa",
        searchEntryName: "default",
        searchEntry: { name: "默认" },
        status: 2,
        count: 0,
      },
    },
    searchResult: [{ site: "audiences", id: "1", uniqueId: "audiences-1", title: "BD 1080p", link: "https://fixture.invalid/torrent?passkey=fixture" }],
    ...overrides,
  } as any;
}

const storage = new MemorySession();
const firstTab = 42;
const secondTab = 43;
const firstStore = { search: search() };
const savedAt = 1_000_000;
assert.equal(await persistSearchRuntimeSession(firstStore, storage, firstTab, savedAt), true);
assert(storage.values.has(searchRuntimeSessionKey(firstTab)), "completed search is stored under its tab-scoped session key");
assert.equal(
  Array.isArray((storage.values.get(searchRuntimeSessionKey(firstTab)) as any).search.searchResult),
  true,
  "the storage boundary preserves searchResult as an array",
);
assert.equal(
  (storage.values.get(searchRuntimeSessionKey(firstTab)) as any).search.snapshot,
  undefined,
  "snapshot data is never persisted",
);

const secondStore = { search: search({ startAt: 0, searchKey: "", searchResult: [], searchPlan: {} }) };
assert.equal(await restoreSearchRuntimeSession(secondStore, storage, secondTab, { now: savedAt + 1 }), false);
assert.equal(secondStore.search.searchKey, "", "another tab cannot read this tab's search");

const restoredStore = { search: search({ startAt: 0, searchKey: "", searchResult: [], searchPlan: {} }) };
assert.equal(await restoreSearchRuntimeSession(restoredStore, storage, firstTab, { now: savedAt + 1 }), true);
assert.equal(restoredStore.search.searchKey, "灼眼的夏娜");
assert.equal(restoredStore.search.searchResult.length, 1);
assert.equal(restoredStore.search.searchResult[0].link, "https://fixture.invalid/torrent?passkey=fixture", "active search rows remain actionable after tab refresh");
assert.equal(restoredStore.search.isSearching, false, "refresh restoration never claims that requests resumed");
assert.equal(
  restoredStore.search.searchPlan["azusa|$|default"].status,
  0,
  "a site request interrupted by refresh becomes retryable",
);
assert.equal(restoredStore.search.searchPlan["azusa|$|default"].statusMsg, "i18n.pageReloaded");

const expiredStore = { search: search({ startAt: 0, searchKey: "", searchResult: [], searchPlan: {} }) };
assert.equal(
  await restoreSearchRuntimeSession(expiredStore, storage, firstTab, { now: savedAt + SEARCH_RUNTIME_SESSION_TTL_MS }),
  false,
  "expired session data is not restored",
);
assert.equal(storage.values.has(searchRuntimeSessionKey(firstTab)), false, "expired data is removed");

const busyStore = { search: search({ isSearching: true }) };
assert.equal(await persistSearchRuntimeSession(busyStore, storage, firstTab, savedAt), false, "active network searches are not checkpointed");
assert.equal(storage.values.has(searchRuntimeSessionKey(firstTab)), false);

const snapshotStore = { search: search({ snapshot: "snapshot-1" }) };
assert.equal(await persistSearchRuntimeSession(snapshotStore, storage, firstTab, savedAt), false, "persistent snapshots are not duplicated in session storage");

const oversizedStore = {
  search: search({ searchResult: [{ site: "fixture", id: "large", title: "x".repeat(SEARCH_RUNTIME_SESSION_MAX_BYTES) }] }),
};
assert.equal(await persistSearchRuntimeSession(oversizedStore, storage, firstTab, savedAt), false, "oversized payloads fail closed");
assert.equal(storage.values.has(searchRuntimeSessionKey(firstTab)), false);

await storage.set({ [searchRuntimeSessionKey(firstTab)]: { version: 99, updatedAt: savedAt, search: search() } });
const malformedStore = { search: search({ startAt: 0, searchKey: "", searchResult: [], searchPlan: {} }) };
assert.equal(await restoreSearchRuntimeSession(malformedStore, storage, firstTab, { now: savedAt + 1 }), false);
assert.equal(storage.values.has(searchRuntimeSessionKey(firstTab)), false, "unsupported records are removed");

console.log("Tab-scoped search runtime recovery, TTL, interrupted status and quota tests passed.");
