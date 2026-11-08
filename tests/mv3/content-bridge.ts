import assert from "node:assert/strict";
import { ContentReferenceStore } from "../../app/src/entries/shared/contentBridge.ts";
import { createMcpContentCapabilities } from "../../app/src/entries/offscreen/utils/mcpContentCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

const ids = ["ref-1", "ref-2", "ref-3"];
const store = new ContentReferenceStore(() => ids.shift() ?? "ref-next");
const parsed = {
  pageType: "list" as const,
  siteId: "site-a",
  keywords: "fixture",
  torrents: [
    { id: "t1", site: "site-a", title: "One", link: "https://tracker.invalid/t/1" },
    { id: "t2", site: "site-a", title: "Two", link: "https://tracker.invalid/t/2" },
  ],
  movies: [],
};
const first = store.set("https://tracker.invalid/torrents", parsed);
assert.equal(first.snapshotId, "ref-2");
assert.equal(first.items.length, 2);
assert.deepEqual(store.select("https://tracker.invalid/torrents", first.snapshotId, [first.items[1].itemKey])?.selectedItemKeys, [first.items[1].itemKey]);
assert.equal(store.resolve("https://tracker.invalid/other", first.snapshotId, [first.items[1].itemKey]), undefined, "navigation invalidates content references");
const second = store.set("https://tracker.invalid/torrents", parsed);
assert.equal(second.snapshotId, "ref-3");
assert.equal(store.resolve("https://tracker.invalid/torrents", second.snapshotId, ["not-a-real-key"]), undefined, "unknown item keys are rejected");
assert.equal(store.select("https://tracker.invalid/torrents", second.snapshotId, [second.items[0].itemKey, second.items[1].itemKey])?.selectedItemKeys.length, 2);
console.log("Content page reference and navigation conflict tests passed.");

const calls: Array<{ type: string; data: any }> = [];
const fakeTorrent = { id: "t1", site: "site-a", title: "Private title", link: "https://tracker.invalid/passkey-secret" };
const send = async (type: string, data?: any): Promise<any> => {
  calls.push({ type, data });
  if (type === "requestContentPage") {
    if (data.input.action === "context") return { status: "ready", instanceId: "instance-1", pageType: "list", siteId: "site-a", snapshotId: "snap-1", selectedItemKeys: ["snap-1:torrent:0"], toolbar: { dockSide: "right" } };
    if (data.input.action === "resolve") return { status: "ready", snapshotId: "snap-1", siteId: "site-a", items: [{ itemKey: "snap-1:torrent:0", torrent: fakeTorrent }] };
    if (data.input.action === "copy_links") return { status: "executed", copiedCount: 1 };
  }
  if (type === "getExtStorage") return { sites: { "site-a": { id: "site-a" } }, downloaders: { qb: { id: "qb", enabled: true, name: "QB" } }, siteDownloadProfiles: {} };
  if (type === "getPtppCollectionItem") return null;
  if (type === "executePtpCommand") return { status: "executed", collected: true };
  return undefined;
};
const confirmations = new McpConfirmationStore({ createToken: (() => { let n = 0; return () => `token-${++n}`; })() });
const content = createMcpContentCapabilities(send, { confirmationStore: confirmations });
const contextResult: any = await content.handlers.get("ptpp.content.context")!({ tabId: 3 });
assert.equal(contextResult.status, "ready");
const downloadInput = { tabId: 3, snapshotId: "snap-1", itemKeys: ["snap-1:torrent:0"], downloaderId: "local" };
const prepare: any = await content.handlers.get("ptpp.content.download_prepare")!(downloadInput);
assert.equal(prepare.status, "ready");
const download: any = await content.handlers.get("ptpp.content.download")!(downloadInput, { requestId: "content-1", capability: "ptpp.content.download", input: downloadInput });
assert.equal(download.status, "confirmation_required");
assert.equal(download.diff[0].path, "selection");
assert.ok(!JSON.stringify(prepare).includes("passkey"), "content projections do not expose download URLs");
assert.ok(calls.some((call) => call.type === "requestContentPage"));
const token = confirmations.approve(download.confirmationId);
const executed: any = await content.handlers.get("ptpp.content.download")!(downloadInput, { requestId: "content-2", capability: "ptpp.content.download", input: downloadInput, confirmationToken: token });
assert.equal(executed.status, "executed");
assert.ok(calls.some((call) => call.type === "executePtpCommand" && call.data.command === "downloads.submit"));
console.log("Content MCP capability projection and confirmation tests passed.");
