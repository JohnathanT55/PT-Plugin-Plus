import assert from "node:assert/strict";
import { createMcpDownloaderCapabilities } from "../../app/src/entries/offscreen/utils/mcpDownloaderCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

let metadata: any = {
  downloaders: {
    qb: {
      id: "qb", type: "qBittorrent", name: "家庭下载器", address: "http://127.0.0.1:8080", username: "admin", password: "secret",
      enabled: true, sortIndex: 100, feature: { CustomPath: true, DefaultAutoStart: false }, suggestFolders: ["/downloads"], suggestTags: ["pt"], excludedSites: ["site-x"],
    },
    tr: { id: "tr", type: "Transmission", name: "备用下载器", address: "http://127.0.0.1:9091", enabled: false, sortIndex: 90, feature: {} },
  },
  defaultDownloader: { id: "qb" },
  siteDownloadProfiles: {
    audiences: { siteId: "audiences", defaultDownloaderId: "qb", byDownloader: { qb: { directories: ["/downloads/audiences"], tags: [], autoStart: true } } },
  },
};
const calls: Array<{ type: string; data: unknown }> = [];
const sendMessage = async (type: string, data?: unknown): Promise<unknown> => {
  calls.push({ type, data });
  if (type === "getExtStorage") return metadata;
  if (type === "setExtStorage") { metadata = (data as any).value; return undefined; }
  if (type === "getDownloaderStatus") return { success: true, action: "status", downloaderId: data, data: { upSpeed: 1, dlSpeed: 2 } };
  throw new Error(`unexpected message ${type}`);
};

let sequence = 0;
const confirmations = new McpConfirmationStore({ createToken: () => `token-${++sequence}` });
const registry = createMcpDownloaderCapabilities(sendMessage, { confirmationStore: confirmations });
const handler = (id: string) => {
  const value = registry.handlers.get(id as any);
  assert(value, `${id} is registered`);
  return value;
};
const request = (capability: string, input: any, token?: string) => ({ requestId: `r-${++sequence}`, capability: capability as any, input, ...(token ? { confirmationToken: token } : {}) });

assert.equal(registry.descriptors.find((item) => item.id === "ptpp.downloader_configs.list")?.kind, "query");
assert.equal(registry.descriptors.find((item) => item.id === "ptpp.downloader_configs.save")?.confirmation, "required");

const listed: any = await handler("ptpp.downloader_configs.list")({});
assert.equal(listed.total, 2);
assert.equal(listed.items[0].hasAddress, true);
assert.equal("address" in listed.items[0], false, "list never returns downloader address");
assert.equal("password" in listed.items[0], false, "list never returns downloader password");

const form: any = await handler("ptpp.downloader_configs.form")({ downloaderId: "qb" });
assert.equal(form.mode, "edit");
assert.equal(form.credentialsExcluded, true);
assert.equal(form.current.hasAddress, true);
assert.equal("address" in form.current, false, "form current values never return address");
assert.equal(form.fields.find((item: any) => item.path === "address").writable, false);
assert.ok(Array.isArray(form.types));
assert.equal(form.localReferenceKind, "downloader-config");

const saveInput = { downloaderId: "qb", patch: { name: "主下载器", sortIndex: 110, feature: { DefaultAutoStart: true } } };
const saveProposal: any = await handler("ptpp.downloader_configs.save")(saveInput, request("ptpp.downloader_configs.save", saveInput));
assert.equal(saveProposal.status, "confirmation_required");
assert.equal(metadata.downloaders.qb.name, "家庭下载器", "save waits for approval");
const saveToken = confirmations.approve(saveProposal.confirmationId)!;
const saved: any = await handler("ptpp.downloader_configs.save")(saveInput, request("ptpp.downloader_configs.save", saveInput, saveToken));
assert.equal(saved.status, "executed");
assert.equal(metadata.downloaders.qb.name, "主下载器");
assert.equal(metadata.downloaders.qb.feature.DefaultAutoStart, true);

const dynamicPatch = { downloaderId: "qb", patch: { timeout: 45_000, suggestTags: ["movie"], advanceAddTorrentOptions: {} } };
const dynamicProposal: any = await handler("ptpp.downloader_configs.save")(dynamicPatch, request("ptpp.downloader_configs.save", dynamicPatch));
assert.equal(dynamicProposal.status, "confirmation_required");
const dynamicToken = confirmations.approve(dynamicProposal.confirmationId)!;
const dynamicSaved: any = await handler("ptpp.downloader_configs.save")(dynamicPatch, request("ptpp.downloader_configs.save", dynamicPatch, dynamicToken));
assert.equal(dynamicSaved.status, "executed");
assert.equal(metadata.downloaders.qb.timeout, 45_000);
assert.deepEqual(metadata.downloaders.qb.suggestTags, ["movie"]);

const enabledInput = { downloaderId: "tr", enabled: true };
const enabledProposal: any = await handler("ptpp.downloader_configs.enabled")(enabledInput, request("ptpp.downloader_configs.enabled", enabledInput));
const enabledToken = confirmations.approve(enabledProposal.confirmationId)!;
await handler("ptpp.downloader_configs.enabled")(enabledInput, request("ptpp.downloader_configs.enabled", enabledInput, enabledToken));
assert.equal(metadata.downloaders.tr.enabled, true);

const defaultInput = { downloaderId: "tr" };
const defaultProposal: any = await handler("ptpp.download_defaults.save")(defaultInput, request("ptpp.download_defaults.save", defaultInput));
const defaultToken = confirmations.approve(defaultProposal.confirmationId)!;
await handler("ptpp.download_defaults.save")(defaultInput, request("ptpp.download_defaults.save", defaultInput, defaultToken));
assert.equal(metadata.defaultDownloader.id, "tr");

const status: any = await handler("ptpp.downloader_configs.test")({ downloaderId: "tr" });
assert.equal(status.status, "ok");

const deleteInput = { downloaderId: "qb" };
const deleteProposal: any = await handler("ptpp.downloader_configs.delete")(deleteInput, request("ptpp.downloader_configs.delete", deleteInput));
assert.equal(deleteProposal.status, "confirmation_required");
const deleteToken = confirmations.approve(deleteProposal.confirmationId)!;
const deleted: any = await handler("ptpp.downloader_configs.delete")(deleteInput, request("ptpp.downloader_configs.delete", deleteInput, deleteToken));
assert.equal(deleted.status, "executed");
assert.equal(metadata.downloaders.qb, undefined);
assert.equal(metadata.siteDownloadProfiles.audiences.byDownloader.qb, undefined);
assert.equal(metadata.siteDownloadProfiles.audiences.defaultDownloaderId, undefined);
assert.ok(calls.some((call) => call.type === "setExtStorage"));

console.log("MCP downloader config tests passed: safe list/form, confirmed non-sensitive patch, enable/default/delete cleanup and connection test.");
