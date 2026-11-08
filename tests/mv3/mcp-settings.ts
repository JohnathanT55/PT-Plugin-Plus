import assert from "node:assert/strict";
import { createMcpSettingsCapabilities } from "../../app/src/entries/offscreen/utils/mcpSettingsCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

const config = {
  theme: "dark",
  lang: "zh_CN",
  isNavBarOpen: true,
  saveTableBehavior: true,
  enableTableMultiSort: false,
  contentScript: { enabled: true, dockSide: "right", edgeOffset: 20, verticalRatio: 0.5, applyTheme: true },
  contextMenus: { enabled: true, allowSelectionTextSearch: true, allowSocialLinkSearch: true, allowLinkDownloadPush: true },
  userInfo: { queueConcurrency: 3, alwaysPickLastUserInfo: true, autoReflush: { enabled: true, interval: 6, retry: { max: 2, interval: 5 } } },
  searchEntity: { queueConcurrency: 4, allowSingleSiteSearch: true, treatTTQueryAsImdbSearch: true, movieSuggestionEnabled: true, movieSuggestionCount: 5, movieSuggestionSearchMode: "id", movieInfoCardEnabled: true },
  download: { clientAutoRefreshInterval: 30, saveDownloadHistory: true, needConfirmWhenExceedSize: false, exceedSize: 10, exceedSizeUnit: "GiB" },
  backup: { encryptionEnabled: true, encryptionKey: "secret-key", retry: { max: 3, interval: 5 }, autoUploadUserData: { enabled: true, serverId: "webdav-1" } },
  autoExtendCookies: { enabled: false, triggerThreshold: 2, extensionDuration: 3 },
  signIn: { enabled: false, paused: false, intervalHours: 24 },
  mcp: { enabled: true, bridgeUrl: "http://127.0.0.1:19799", bridgeToken: "bridge-secret", timeoutMs: 30000 },
} as any;
const metadata = { defaultDownloader: { id: "transmission" }, downloaders: { transmission: { id: "transmission", name: "Transmission", type: "transmission", enabled: true } }, siteDownloadProfiles: { audiences: { defaultDownloaderId: "transmission", byDownloader: { transmission: { directories: ["/downloads/audiences"], defaultDirectory: "/downloads/audiences", tags: ["audiences"], defaultTag: "audiences", autoStart: true } } } }, defaultSolutionId: "default", solutions: {}, backupServers: {} } as any;
let stored = structuredClone(config);
const writes: unknown[] = [];
const confirmationStore = new McpConfirmationStore({ createToken: (() => { let i = 0; return () => `token-${++i}`; })() });
const registry = createMcpSettingsCapabilities(async (type, data) => {
  if (type === "getExtStorage") return data === "config" ? stored : metadata;
  if (type === "setExtStorage") { stored = structuredClone((data as any).value); writes.push(data); return undefined; }
  throw new Error(`Unexpected message ${type}`);
}, { confirmationStore });
const call = async (name: string, input: unknown = {}) => {
  const handler = registry.handlers.get(name as any);
  assert(handler, `${name} is registered`);
  return handler(input);
};

const overview: any = await call("ptpp.settings.get");
assert.equal(overview.groups.interface.settings.theme, "dark");
assert.equal(overview.groups.backup.settings["backup.encryptionKey"], undefined, "raw encryption key is never returned");
assert.equal(overview.settings["mcp.bridgeToken"], undefined, "bridge token is never exposed");
assert.equal(overview.semantics.defaultDownloaderConfigured, true);
assert.equal(overview.relations.defaultDownloader.name, "Transmission");
assert.equal(overview.relations.siteDownloadProfiles[0].defaultDownloaderId, "transmission");
assert.deepEqual(overview.relations.siteDownloadProfiles[0].byDownloader.transmission, { directories: ["/downloads/audiences"], defaultDirectory: "/downloads/audiences", tags: ["audiences"], defaultTag: "audiences", autoStart: true });
assert.ok(overview.fields.some((field: any) => field.path === "searchEntity.queueConcurrency" && field.schema.minimum === 1));

const toolbarForm: any = await call("ptpp.settings.form", { group: "toolbar" });
assert.equal(toolbarForm.status, "ready");
assert.equal(toolbarForm.group.id, "toolbar");
assert.equal(toolbarForm.values["contentScript.dockSide"], "right");
assert.ok(toolbarForm.fields.some((field: any) => field.path === "contentScript.dockSide" && field.schema.enum.includes("left")));
assert.equal(toolbarForm.sensitiveExcluded, true);
assert.equal(toolbarForm.save.executionCapability, "ptpp.settings.apply_patch");

const searchForm: any = await call("ptpp.settings.form", { group: "search" });
assert.equal(searchForm.status, "ready");
assert.equal(searchForm.values["searchEntity.queueConcurrency"], 4);
assert.ok(searchForm.fields.some((field: any) => field.path === "searchEntity.movieSuggestionCount" && field.schema.maximum === 10));

const downloadForm: any = await call("ptpp.settings.form", { group: "download" });
assert.equal(downloadForm.status, "ready");
assert.ok(downloadForm.fields.some((field: any) => field.path === "download.localDownloadMethod" && field.schema.enum.includes("browser")));

const moviesForm: any = await call("ptpp.settings.form", { group: "movies" });
assert.equal(moviesForm.status, "ready");
assert.ok(moviesForm.fields.some((field: any) => field.path === "socialSiteInformation.movieEntityCache.maxEntries"));

const userDataForm: any = await call("ptpp.settings.form", { group: "userData" });
assert.equal(userDataForm.status, "ready");
assert.ok(userDataForm.fields.some((field: any) => field.path === "myDataTableControl.showNextLevelInTable"));

const invalidForm: any = await call("ptpp.settings.form", { group: "not-a-group" });
assert.equal(invalidForm.status, "invalid");
assert.ok(invalidForm.availableGroups.some((item: any) => item.id === "interface"));

const before = JSON.stringify(stored);
const valid: any = await call("ptpp.settings.validate", { changes: [{ path: "theme", value: "light" }, { path: "searchEntity.queueConcurrency", value: 2 }] });
assert.equal(valid.valid, true);
assert.equal(valid.changes.length, 2);
assert.equal(JSON.stringify(stored), before, "validate never writes settings");

const proposal: any = await call("ptpp.settings.propose_patch", { patch: { theme: "light", "contentScript.dockSide": "left" } });
assert.equal(proposal.status, "proposal");
assert.equal(proposal.requiresConfirmation, true);
assert.equal(proposal.next.theme, "light");
assert.equal(proposal.executionCapability, "ptpp.settings.apply_patch");
assert.deepEqual(proposal.executionInput.changes, [{ path: "theme", value: "light" }, { path: "contentScript.dockSide", value: "left" }]);

const invalid: any = await call("ptpp.settings.validate", { changes: [{ path: "mcp.bridgeToken", value: "new-secret" }, { path: "searchEntity.queueConcurrency", value: 99 }] });
assert.equal(invalid.valid, false);
assert.equal(invalid.errors.length, 2);
assert.equal(writes.length, 0, "invalid proposal never writes settings");

const proposal2: any = await call("ptpp.settings.propose_patch", { changes: [{ path: "theme", value: "light" }] });
const pending: any = await call("ptpp.settings.apply_patch", { changes: [{ path: "theme", value: "light" }] });
assert.equal(pending.status, "confirmation_required");
assert.equal(writes.length, 0);
stored.lang = "en_US"; // An unrelated edit made while approval is pending must survive.
const token = confirmationStore.approve(proposal2.confirmationId)!;
const applied: any = await registry.handlers.get("ptpp.settings.apply_patch")!({ changes: [{ path: "theme", value: "light" }] }, { requestId: "test-request", capability: "ptpp.settings.apply_patch", input: {}, confirmationToken: token });
assert.equal(applied.status, "applied");
assert.equal(stored.theme, "light");
assert.equal(stored.lang, "en_US");
assert.equal(writes.length, 1);

const proposal3: any = await call("ptpp.settings.propose_patch", { changes: [{ path: "theme", value: "dark" }] });
stored.theme = "auto"; // The approved field itself changed: do not overwrite it.
const token3 = confirmationStore.approve(proposal3.confirmationId)!;
const conflict: any = await registry.handlers.get("ptpp.settings.apply_patch")!({ changes: [{ path: "theme", value: "dark" }] }, { requestId: "test-conflict", capability: "ptpp.settings.apply_patch", input: {}, confirmationToken: token3 });
assert.equal(conflict.status, "conflict");
assert.equal(stored.theme, "auto");
assert.equal(writes.length, 1);

console.log("MCP settings assistant tests passed: grouped read, semantic redaction, validation, diff preview, confirmation and apply.");
