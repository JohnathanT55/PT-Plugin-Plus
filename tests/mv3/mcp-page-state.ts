import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { opaquePageItemId, pageContextKey, projectMcpTableSort, sanitizeMcpPageState } from "../../app/src/entries/shared/mcpPageState.ts";
import { createMcpSearchViewRegistry } from "../../app/src/entries/offscreen/utils/mcpSearchViewRegistry.ts";
import type { IMcpSearchViewApplyMessage, McpSearchViewUpdate } from "../../app/src/entries/shared/mcpSearchView.ts";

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
assert.deepEqual(sanitizeMcpPageState({ page: 1, itemsPerPage: -1 }), { page: 1, itemsPerPage: -1 });
assert.equal(sanitizeMcpPageState({ page: null, itemsPerPage: true }), undefined);
assert.deepEqual(projectMcpTableSort([{ key: "disabled", order: false }, { key: "ascending", order: true }, { key: "descending", order: "desc" }]), [{ key: "ascending", order: "asc" }, { key: "descending", order: "desc" }]);

{
  const registry = createMcpSearchViewRegistry(30);
  function makeView(instanceId: string, jobId?: string) {
    const outbound: IMcpSearchViewApplyMessage[] = [];
    let receive!: (message: McpSearchViewUpdate) => void;
    let disconnect!: () => void;
    registry.attach({
      onMessage: { addListener: (handler: typeof receive) => { receive = handler; } },
      onDisconnect: { addListener: (handler: typeof disconnect) => { disconnect = handler; } },
      postMessage: (message: IMcpSearchViewApplyMessage) => { outbound.push(message); },
    } as unknown as Parameters<typeof registry.attach>[0]);
    const pageState = (jobId: string | undefined) => ({ route: "SearchEntity", visible: true, jobId, page: 1 });
    const publish = (jobId?: string) => receive({ kind: "state", instanceId, state: pageState(jobId) });
    publish(jobId);
    return { outbound, publish, reply: (id: number, state?: unknown) => receive({ kind: "applied", requestId: id, state: state as any }), close: () => disconnect() };
  }
  const primary = makeView("primary", "job-1");
  const sibling = makeView("sibling", "job-1");
  const ordinary = makeView("non-mcp");
  assert.deepEqual(registry.resolve({ jobId: "job-1" }), { status: "ambiguous" });
  assert.deepEqual(registry.resolve({ instanceId: "primary", jobId: "job-2" }), { status: "conflict" });
  assert.deepEqual(registry.resolve({ jobId: "absent" }), { status: "not_open" });
  const resolution = registry.resolve({ instanceId: "primary", jobId: "job-1" });
  assert.equal(resolution.status, "found");
  if (resolution.status !== "found") throw new Error("Expected exact target");
  const pending = registry.apply(resolution.target, { itemsPerPage: 25, page: 2 });
  assert.equal(sibling.outbound.length, 0);
  assert.equal(ordinary.outbound.length, 0);
  assert.equal(primary.outbound[0].jobId, "job-1");
  assert.deepEqual(primary.outbound[0].patch, { itemsPerPage: 25, page: 2 });
  sibling.reply(primary.outbound[0].requestId, { route: "SearchEntity", visible: true, jobId: "job-1" });
  primary.reply(primary.outbound[0].requestId, {
    route: "SearchEntity", visible: true, jobId: "job-1", page: 2, itemsPerPage: 25,
    resultCount: 49, totalResults: 700, presentationTruncated: true, jobTruncated: false,
    filters: { password: "private" },
  });
  assert.deepEqual(await pending, {
    status: "applied", instanceId: "primary", state: {
      route: "SearchEntity", visible: true, jobId: "job-1", page: 2, itemsPerPage: 25,
      resultCount: 49, totalResults: 700, presentationTruncated: true, jobTruncated: false,
    },
  });
  const stale = registry.apply(resolution.target, { page: 1 });
  primary.publish("job-2");
  primary.reply(primary.outbound[1].requestId, { route: "SearchEntity", visible: true, jobId: "job-1" });
  assert.equal((await stale).status, "conflict", "a late reply for a replaced search cannot acknowledge a write");
  assert.equal((await registry.apply(resolution.target, { page: 1 })).status, "conflict");
  const missing = registry.apply({ instanceId: "sibling", jobId: "job-1" }, { page: 1 });
  sibling.close();
  assert.equal((await missing).status, "not_open");
  assert.equal((await registry.apply({ instanceId: "primary", jobId: "job-2" }, { page: 3 })).status, "timeout");
  primary.close();
  assert.deepEqual(registry.resolve({ instanceId: "primary" }), { status: "not_open" });
}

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

const searchView = [
  readFileSync("app/src/entries/options/views/Overview/SearchEntity/Index.vue", "utf8"),
  readFileSync("app/src/entries/options/views/Overview/SearchEntity/utils/useSearchMcpBridge.ts", "utf8"),
].join("\n");
assert.match(
  searchView,
  /const mcpTableState = computed\([\s\S]*?route: "SearchEntity"[\s\S]*?jobId: source\?\.jobId[\s\S]*?selectionIds:[\s\S]*?source\.refsByRow\[uniqueId\]/,
  "search page publishes selection IDs that resolve against the presented job",
);

const myDataView = [
  readFileSync("app/src/entries/options/views/Overview/MyData/Index.vue", "utf8"),
  readFileSync("app/src/entries/options/views/Overview/MyData/utils/useMyDataAiContext.ts", "utf8"),
].join("\n");
assert.match(myDataView, /aiContextSession\.setState\(\{[\s\S]*?selectionIds:[\s\S]*?sortBy:[\s\S]*?page:[\s\S]*?itemsPerPage:[\s\S]*?columns:/);
assert.match(myDataView, /v-model:page="tablePage"/);

const clientView = readFileSync("app/src/entries/options/views/Overview/MyClient/Index.vue", "utf8");
assert.match(clientView, /setMcpPageState\("downloaders",[\s\S]*?page: tablePage\.value,[\s\S]*?columns:/);
assert.doesNotMatch(clientView, /filters:[\s\S]*?columns: \(\(configStore\.tableBehavior\["MyClient"\]\)/);

const reseedView = readFileSync("app/src/entries/options/views/Overview/KeepUploadTask/Index.vue", "utf8");
assert.match(reseedView, /setMcpPageState\("reseed",[\s\S]*?filters:[\s\S]*?sortBy:[\s\S]*?page:[\s\S]*?itemsPerPage:[\s\S]*?columns:/);
assert.match(reseedView, /v-model:page="tablePage"/);
assert.match(reseedView, /chrome\.storage\.local\.onChanged\.addListener\(onStorageChanged\)/, "reseed page reloads after external storage writes");
assert.match(reseedView, /generation !== loadGeneration/, "reseed loads ignore stale asynchronous responses");
assert.match(reseedView, /selectedTasks\.value = selectedTasks\.value\.filter\(\(id\) => validIds\.has\(id\)\)/, "reseed selection follows current task IDs after refresh");
assert.match(reseedView, /Preserve the last known-good rows on transient storage\/MCP failures/, "transient reseed refresh failures do not erase the last known state");
assert.match(reseedView, /expectedRevisions: batchRevisions/, "reseed batch deletion binds to the exact displayed task revisions");
assert.match(reseedView, /expectedTaskRevision: await getReseedTaskRevision\(task\)/, "reseed row actions reject stale displayed tasks");
assert.match(reseedView, /const remaining = ids\.filter\(\(id\) => tasks\.value\.some\(\(task\) => task\.id === id\)\)/, "partial reseed deletion keeps only surviving task selections");

const bridgeView = [
  readFileSync("app/src/entries/offscreen/utils/mcpBridge.ts", "utf8"),
  ...readdirSync("app/src/entries/offscreen/utils/mcpBridge")
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => readFileSync(`app/src/entries/offscreen/utils/mcpBridge/${f}`, "utf8")),
].join("\n");
assert.match(
  bridgeView,
  /const previous = pageContexts\.get\(key\)[\s\S]*?registration\.context !== undefined[\s\S]*?previous\?\.context[\s\S]*?registration\.state !== undefined[\s\S]*?previous\?\.state/,
  "same-instance context and state updates preserve each other",
);

const aiContextView = readFileSync("app/src/entries/options/utils/aiContext.ts", "utf8");
assert.match(
  aiContextView,
  /setState\(state: IMcpPageState\) \{\s*if \(page\) void pageContextLifecycle\.set\(\{ page, instanceId, state \}\)/,
  "My Data AI context and table state share a stable page instance",
);

const appView = readFileSync("app/src/entries/options/App.vue", "utf8");
assert.match(appView, /const formId = page === "settings-base" \? `settings-base:\$\{name\}` : undefined/);
assert.match(appView, /setMcpPageState\(page, \{ route: path, visible: true, \..*formId/);
assert.doesNotMatch(appView, /route\.fullPath/);

for (const [file, page, formPattern] of [
  ["SetDownloader/Index.vue", "settings-downloader", /formId:/],
  ["SetSite/Index.vue", "settings-site", /formId:/],
  ["SetDownloadPaths/Index.vue", "settings-download-paths", /formId:/],
  ["SetSearchSolution/Index.vue", "settings-search-solution", /formId:/],
  ["SetBackup/Index.vue", "settings-backup", /formId:/],
] as const) {
  const view = readFileSync(`app/src/entries/options/views/Settings/${file}`, "utf8");
  assert.match(view, new RegExp(`setMcpPageState\\("${page}"`), `${file} publishes page state`);
  assert.match(view, /selectionIds:|filters:/, `${file} publishes bounded table state`);
  assert.match(view, formPattern, `${file} publishes active form identity`);
  assert.match(view, /onBeforeUnmount\(\(\) => clearMcpPageState/, `${file} clears state on unmount`);
}

for (const [file, page] of [
  ["DownloadHistory/Index.vue", "download-history"],
  ["MyCollection/Index.vue", "collection"],
  ["SearchResultSnapshot/Index.vue", "snapshot"],
] as const) {
  const view = readFileSync(`app/src/entries/options/views/Overview/${file}`, "utf8");
  assert.match(view, new RegExp(`setMcpPageState\\("${page}"`), `${file} publishes page state`);
  assert.match(view, /page: tablePage\.value/);
  assert.match(view, /columns:/);
  assert.match(view, /v-model:page="tablePage"/);
}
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
