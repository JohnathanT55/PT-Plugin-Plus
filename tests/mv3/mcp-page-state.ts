import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { opaquePageItemId, pageContextKey, sanitizeMcpPageState } from "../../app/src/entries/shared/mcpPageState.ts";

const state = sanitizeMcpPageState({
  route: "SearchEntity",
  visible: true,
  jobId: "job-1",
  selectionIds: ["a", "a", "b"],
  filters: { site: "audiences", minSize: 10, password: "must-not-pass", url: "https://private.invalid" },
  sortBy: [
    { key: "seeders", order: "desc" },
    { key: "bad", order: "sideways" },
  ],
  page: 2,
  itemsPerPage: 50,
  columns: ["title", "size", "size", "password"],
  formId: "search-form",
  draftRevision: "rev-1",
});
assert.deepEqual(state?.selectionIds, ["a", "b"]);
assert.equal(state?.jobId, "job-1");
assert.equal(state?.page, 2);
assert.deepEqual(state?.columns, ["title", "size"]);
assert.equal(state?.filters?.site, "audiences");
assert.equal(state?.filters?.password, undefined);
assert.equal(state?.filters?.url, undefined);
assert.equal(sanitizeMcpPageState({ filters: { passwordHash: "x", apiKeyHint: "x" } }), undefined);
assert.deepEqual(state?.sortBy, [{ key: "seeders", order: "desc" }]);
assert.equal(pageContextKey("search", "instance-1"), "search:instance-1");
assert.equal(pageContextKey("search"), "search:legacy");
assert.equal(opaquePageItemId("https://private.invalid/item/1"), "item-79183b32");
assert.equal(sanitizeMcpPageState({ filters: { password: "x" } }), undefined);

const snapshotView = readFileSync("app/src/entries/options/views/Overview/SearchResultSnapshot/Index.vue", "utf8");
assert.match(
  snapshotView,
  /function reconcileSnapshotSelection\(\)/,
  "snapshot page has an external-selection reconciliation helper",
);
assert.match(
  snapshotView,
  /metadataStore\.getSearchSnapshotList\.map\(\(\{ id \}\) => id\)/,
  "snapshot selection is bounded by the current metadata IDs",
);
assert.match(
  snapshotView,
  /watch\(\(\) => metadataStore\.getSearchSnapshotList\.map\(\(\{ id \}\) => id\), reconcileSnapshotSelection/,
  "external snapshot changes trigger selection reconciliation",
);

const searchView = readFileSync("app/src/entries/options/views/Overview/SearchEntity/Index.vue", "utf8");
assert.match(
  searchView,
  /const mcpTableState = computed\([\s\S]*?route: "SearchEntity"[\s\S]*?jobId: source\?\.jobId[\s\S]*?selectionIds:[\s\S]*?source\.refsByRow\[uniqueId\]/,
  "search page publishes selection IDs that resolve against the presented job",
);
assert.match(
  searchView,
  /aiContextSession\.set\([\s\S]*?}, mcpTableState\.value\)/,
  "table state and AI summary are published atomically for the same instance",
);
assert.match(
  searchView,
  /onBeforeUnmount\(\(\) => \{\s*aiContextSession\.clear\(\)/,
  "leaving the search page clears its published MCP state",
);
console.log(
  "MCP page-state projection tests passed: bounded state, secret-key filtering, stable selection and instance keys.",
);
