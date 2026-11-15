import assert from "node:assert/strict";
import { createMcpSiteCapabilities } from "../../app/src/entries/offscreen/utils/mcpSiteCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";
import { mcpLocalReferences } from "../../app/src/entries/offscreen/utils/mcpLocalReferences.ts";

const metadata: any = {
  sites: {
    audiences: {
      id: "audiences",
      url: "https://private.example.test",
      sortIndex: 90,
      groups: ["电影"],
      allowSearch: true,
      allowQueryUserInfo: true,
      timeout: 30_000,
      inputSetting: { username: "alice", passkey: "secret" },
      merge: { name: "我的站点" },
    },
  },
  siteNameMap: { audiences: "我的站点" },
  siteHostMap: {},
  downloaders: {
    qb: { id: "qb", name: "下载器", type: "qBittorrent", enabled: true },
  },
  siteDownloadProfiles: {
    audiences: {
      siteId: "audiences",
      defaultDownloaderId: "qb",
      byDownloader: { qb: { directories: ["/private/path"], tags: ["电影"], autoStart: true } },
    },
  },
};

const calls: Array<{ type: string; data: unknown }> = [];
const sendMessage = async (type: string, data?: unknown): Promise<unknown> => {
  calls.push({ type, data });
  if (type === "getExtStorage") return metadata;
  if (type === "setExtStorage") {
    Object.assign(metadata, (data as any).value);
    return undefined;
  }
  throw new Error(`unexpected message ${type}`);
};

let sequence = 0;
const confirmations = new McpConfirmationStore({ createToken: () => `token-${++sequence}` });
const registry = createMcpSiteCapabilities(sendMessage, {
  confirmationStore: confirmations,
  getSiteMetadata: async () => ({
    id: "audiences",
    name: "Audiences",
    schema: "NexusPHP",
    type: "private",
    urls: ["https://private.example.test"],
    tags: ["电影"],
    search: {},
    userInfo: {},
    signIn: { enabled: true, source: "site", path: "/attendance.php" },
    userInputSettingMeta: [
      { name: "username", label: "用户名", required: true },
      { name: "passkey", label: "Passkey", required: true },
    ],
  } as any),
});
const handler = (id: string) => {
  const value = registry.handlers.get(id as any);
  assert(value, `${id} is registered`);
  return value;
};
const request = (capability: string, input: unknown, token?: string) => ({
  requestId: `r-${++sequence}`,
  capability: capability as any,
  input,
  ...(token ? { confirmationToken: token } : {}),
});

assert.equal(registry.descriptors.length, 7);
assert.equal(registry.descriptors.find((item) => item.id === "ptpp.site_configs.save")?.confirmation, "required");

const catalog: any = await handler("ptpp.site_catalog.list")({});
assert.equal(catalog.total, 1);
assert.equal(catalog.items[0].siteId, "audiences");
assert.equal("url" in catalog.items[0], false, "catalog must not expose site URL");
assert.equal(catalog.items[0].signInEnabled, false, "MCP site defaults must keep sign-in opt-in");

const form: any = await handler("ptpp.site_configs.form")({ siteId: "audiences" });
assert.equal(form.status, "ok");
assert.equal(form.current.customUrlConfigured, true);
assert.equal(form.current.inputSettings.find((item: any) => item.name === "passkey").configured, true);
assert.equal("url" in form.current, false, "form must not expose site URL");
assert.equal(form.sensitiveFields.includes("inputSetting"), true);
assert.equal(form.localReferenceKind, "site-config");
assert.ok(Array.isArray(form.searchEntries));

const siteInput = { siteId: "audiences", patch: { allowSearch: false, sortIndex: 120, "merge.name": "新名称" } };
const siteProposal: any = await handler("ptpp.site_configs.save")(siteInput, request("ptpp.site_configs.save", siteInput));
assert.equal(siteProposal.status, "confirmation_required");
assert.equal(metadata.sites.audiences.allowSearch, true, "site save waits for approval");
const siteToken = confirmations.approve(siteProposal.confirmationId)!;
const siteSaved: any = await handler("ptpp.site_configs.save")(siteInput, request("ptpp.site_configs.save", siteInput, siteToken));
assert.equal(siteSaved.status, "executed");
assert.equal(metadata.sites.audiences.allowSearch, false);
assert.equal(metadata.siteNameMap.audiences, "新名称");

const stagedSite = mcpLocalReferences.put("site-config", {
  id: "newsite", url: "https://private.example.test", merge: { name: "暂存站点" }, sortIndex: 101,
  inputSetting: { username: "bob", passkey: "secret" }, allowSearch: true, allowQueryUserInfo: true,
}, { targetId: "newsite" });
const createSiteInput = { siteId: "newsite", localRef: stagedSite.ref };
const createSiteProposal: any = await handler("ptpp.site_configs.save")(createSiteInput, request("ptpp.site_configs.save", createSiteInput));
assert.equal(createSiteProposal.status, "confirmation_required");
const createSiteToken = confirmations.approve(createSiteProposal.confirmationId)!;
const createdSite: any = await handler("ptpp.site_configs.save")(createSiteInput, request("ptpp.site_configs.save", createSiteInput, createSiteToken));
assert.equal(createdSite.status, "executed");
assert.equal(metadata.sites.newsite.merge.name, "暂存站点");

const profile: any = await handler("ptpp.site_download_profiles.get")({ siteId: "audiences" });
assert.equal(profile.directoryCount ?? profile.bindings[0].directoryCount, 1);
assert.equal(profile.directoriesExcluded, true);
assert.equal("directories" in profile.bindings[0], false, "profile must not expose local directories");
assert.equal(
  (registry.descriptors.find((item) => item.id === "ptpp.site_download_profiles.delete")?.inputSchema as any)?.required?.includes("downloaderId"),
  false,
  "omitting downloaderId must be supported for clearing all site bindings",
);

const profileInput = { siteId: "audiences", downloaderId: "qb", target: { tags: ["剧集"], autoStart: false } };
const profileProposal: any = await handler("ptpp.site_download_profiles.save")(profileInput, request("ptpp.site_download_profiles.save", profileInput));
assert.equal(profileProposal.status, "confirmation_required");
const profileToken = confirmations.approve(profileProposal.confirmationId)!;
const profileSaved: any = await handler("ptpp.site_download_profiles.save")(profileInput, request("ptpp.site_download_profiles.save", profileInput, profileToken));
assert.equal(profileSaved.status, "executed");
assert.deepEqual(metadata.siteDownloadProfiles.audiences.byDownloader.qb.directories, ["/private/path"], "save preserves local directory");
assert.deepEqual(metadata.siteDownloadProfiles.audiences.byDownloader.qb.tags, ["剧集"]);
assert.equal(metadata.siteDownloadProfiles.audiences.byDownloader.qb.autoStart, false);

const deleteInput = { siteId: "audiences", downloaderId: "qb" };
const deleteProposal: any = await handler("ptpp.site_download_profiles.delete")(deleteInput, request("ptpp.site_download_profiles.delete", deleteInput));
assert.equal(deleteProposal.status, "confirmation_required");
const deleteToken = confirmations.approve(deleteProposal.confirmationId)!;
const deleted: any = await handler("ptpp.site_download_profiles.delete")(deleteInput, request("ptpp.site_download_profiles.delete", deleteInput, deleteToken));
assert.equal(deleted.status, "executed");
assert.equal(metadata.siteDownloadProfiles.audiences, undefined);
assert.ok(calls.some((call) => call.type === "setExtStorage"));

const siteDeleteInput = { siteId: "newsite" };
const siteDeleteProposal: any = await handler("ptpp.site_configs.delete")(siteDeleteInput, request("ptpp.site_configs.delete", siteDeleteInput));
assert.equal(siteDeleteProposal.status, "confirmation_required");
const siteDeleteToken = confirmations.approve(siteDeleteProposal.confirmationId)!;
const siteDeleted: any = await handler("ptpp.site_configs.delete")(siteDeleteInput, request("ptpp.site_configs.delete", siteDeleteInput, siteDeleteToken));
assert.equal(siteDeleted.status, "executed");
assert.equal(metadata.sites.newsite, undefined);

console.log("MCP site capability tests passed: safe catalog/form, confirmed site settings and download profile actions.");
