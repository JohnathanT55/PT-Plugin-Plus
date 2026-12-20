import assert from "node:assert/strict";
import { ContentReferenceStore } from "../../app/src/entries/shared/contentBridge.ts";
import { commandCollectionTorrent } from "../../app/src/entries/offscreen/utils/commandBus/helpers.ts";
import { createMcpContentCapabilities } from "../../app/src/entries/offscreen/utils/mcpContentCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";

const detail = { site: "monikadesign", title: "Fixture S03", url: "https://tracker.invalid/torrents/5709" };
for (const id of [5709, "5709", "abc-123"]) {
  const torrent = { ...detail, id };
  assert.deepEqual(commandCollectionTorrent(torrent), torrent, "favorites preserve numeric and string torrent IDs");
}
for (const id of [undefined, null, false, {}, [], NaN, Infinity]) {
  assert.throws(() => commandCollectionTorrent({ ...detail, id }), /torrent is invalid/);
}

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
const fakeMovie = {
  id: "tt1234567",
  titles: ["Fixture Movie", "剧场版 Fixture"],
  external_ids: { imdb: "tt1234567", douban: "123456", tmdb: "999", bangumi: "bad-value" },
};
const metadata: any = { sites: { "site-a": { id: "site-a" } }, siteHostMap: { "tracker.invalid": "site-a" }, defaultDownloader: { id: "qb", folder: "" }, downloaders: { qb: { id: "qb", enabled: true, name: "QB" }, tr: { id: "tr", enabled: true, name: "TR" } }, siteDownloadProfiles: {} };
let contentReady = true;
const send = async (type: string, data?: any): Promise<any> => {
  calls.push({ type, data });
  if (type === "requestContentPage") {
    if (!contentReady) return { status: "conflict", reason: "content_reference_expired" };
    if (data.input.action === "context") return { status: "ready", instanceId: "instance-1", pageType: "list", siteId: "site-a", snapshotId: "snap-1", selectedItemKeys: ["snap-1:torrent:0"], toolbar: { dockSide: "right" } };
    if (data.input.action === "parse") return { status: "ready", pageType: "list", siteId: "site-a", snapshotId: "snap-1", items: [{ itemKey: "snap-1:torrent:0", torrent: fakeTorrent }], movieItems: [{ itemKey: "snap-1:movie:0", movie: fakeMovie }] };
    if (data.input.action === "resolve") {
      const movie = data.input.itemKeys?.includes("snap-1:movie:0");
      return { status: "ready", snapshotId: "snap-1", siteId: "site-a", socialSite: "imdb", items: movie ? [] : [{ itemKey: "snap-1:torrent:0", torrent: fakeTorrent }], movieItems: movie ? [{ itemKey: "snap-1:movie:0", movie: fakeMovie }] : [] };
    }
    if (data.input.action === "copy_links") return { status: "executed", copiedCount: 1 };
    if (data.input.action === "selection") return { status: "executed", selectedItemKeys: data.input.itemKeys };
    if (data.input.action === "toolbar_position") return { status: "executed" };
  }
  if (type === "getExtStorage") return metadata;
  if (type === "getPtppCollectionItem") return null;
  if (type === "executePtpCommand") return { status: "executed", collected: true };
  return undefined;
};
const confirmations = new McpConfirmationStore({ createToken: (() => { let n = 0; return () => `token-${++n}`; })() });
const content = createMcpContentCapabilities(send, { confirmationStore: confirmations });
const descriptor = (id: string) => content.descriptors.find((item) => item.id === id);
assert.ok(descriptor("ptpp.browser.open_options")?.inputSchema.properties.path.enum.includes("/search-entity"), "options navigation exposes only fixed internal paths");
assert.equal(descriptor("ptpp.browser.search_selection")?.inputSchema.required.includes("keyword"), true, "selection search requires a keyword");
assert.equal(descriptor("ptpp.browser.search_selection")?.inputSchema.properties.keyword.maxLength, 500, "selection search keyword is bounded");
assert.equal(descriptor("ptpp.browser.search_movie")?.inputSchema.properties.provider.enum.includes("imdb"), true, "movie search restricts providers");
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

const browserPush = content.handlers.get("ptpp.browser.push_link")!;
const linkInput = { link: "https://tracker.invalid/download?id=private-passkey", downloaderId: "qb" };
const pushProposal: any = await browserPush(linkInput, { requestId: "link-1", capability: "ptpp.browser.push_link", input: linkInput });
assert.equal(pushProposal.status, "confirmation_required", "browser link push is confirmation-bound");
assert.ok(!JSON.stringify(pushProposal).includes("private-passkey"), "browser push confirmation does not echo the private URL");
const pushToken = confirmations.approve(pushProposal.confirmationId);
const pushResult: any = await browserPush(linkInput, { requestId: "link-2", capability: "ptpp.browser.push_link", input: linkInput, confirmationToken: pushToken });
assert.equal(pushResult.status, "executed");
assert.ok(calls.some((call) => call.type === "executePtpCommand" && call.data.command === "downloads.submit" && call.data.input.items[0].torrent.link.includes("private-passkey")), "approved browser link is consumed locally");
const invalidPush: any = await browserPush({ link: "javascript:alert(1)" }, { requestId: "link-3", capability: "ptpp.browser.push_link", input: { link: "javascript:alert(1)" } });
assert.equal(invalidPush.status, "invalid", "non-http browser links are rejected");

const call = (capability: string, input: any, token?: string) => content.handlers.get(capability as any)!(input, { requestId: crypto.randomUUID(), capability: capability as any, input, ...(token ? { confirmationToken: token } : {}) });
const originalChoice = { link: linkInput.link };
const defaultProposal: any = await call("ptpp.browser.push_link", originalChoice);
const recovered = confirmations.getExecution(defaultProposal.confirmationId)!;
assert.deepEqual(recovered.input, originalChoice, "UI recovery preserves the caller's default choice and schema");
metadata.defaultDownloader.id = "tr";
const submissionsBeforeConflict = calls.filter((c) => c.type === "executePtpCommand").length;
const changedDefault: any = await call("ptpp.browser.push_link", recovered.input, confirmations.approve(defaultProposal.confirmationId));
assert.equal(changedDefault.status, "conflict", "a changed default target requires a new review");
assert.equal(calls.filter((c) => c.type === "executePtpCommand").length, submissionsBeforeConflict);
metadata.siteDownloadProfiles["site-a"] = { byDownloader: { qb: { directories: ["/fixture/site"], tags: [] } } };
const boundProposal: any = await call("ptpp.browser.push_link", originalChoice);
await call("ptpp.browser.push_link", originalChoice, confirmations.approve(boundProposal.confirmationId));
const boundItem = calls.filter((c) => c.type === "executePtpCommand").at(-1)!.data.input.items[0];
assert.equal(boundItem.downloaderId, "qb", "site directory binding wins over global downloader");
assert.equal(boundItem.addTorrentOptions.savePath, "/fixture/site");
const replay: any = await call("ptpp.browser.push_link", originalChoice, pushToken);
assert.equal(replay.status, "conflict", "a consumed approval cannot push twice");

const parsedResult: any = await call("ptpp.content.parse", { tabId: 3 });
assert.equal(parsedResult.items.length, 1);
assert.equal(parsedResult.movies.length, 1);
assert.deepEqual(parsedResult.movies[0].externalIds, { imdb: "tt1234567", douban: "123456", tmdb: "999" }, "movie projection keeps only validated external IDs");
assert.deepEqual(parsedResult.movies[0].titles, ["Fixture Movie", "剧场版 Fixture"]);
assert.ok(!JSON.stringify(parsedResult).includes("passkey"), "parsed torrent projection omits private URLs");
const refs = { tabId: 3, snapshotId: "snap-1", itemKeys: ["snap-1:torrent:0"] };
assert.equal((await call("ptpp.content.selection", { ...refs, mode: "none", itemKeys: [] }) as any).status, "executed");
for (const mode of ["all", "seeding", "not_seeding"] as const) {
  const before = calls.length;
  const selectionResult: any = await call("ptpp.content.selection", { tabId: 3, snapshotId: "snap-1", itemKeys: [], mode });
  assert.equal(selectionResult.status, "executed");
  const selectionCall = calls.slice(before).find((item) => item.type === "requestContentPage" && item.data.input.action === "selection");
  assert.equal(selectionCall?.data.input.selectionMode, mode, `selection mode ${mode} is forwarded to the content bridge`);
}
for (const capability of ["ptpp.content.copy_links", "ptpp.content.collection", "ptpp.content.toolbar_position"]) {
  const input = capability.endsWith("toolbar_position") ? { tabId: 3, dockSide: "right", reset: true } : refs;
  const proposal: any = await call(capability, input);
  assert.equal(proposal.status, "confirmation_required");
  const result: any = await call(capability, input, confirmations.approve(proposal.confirmationId));
  assert.equal(result.status, "executed");
}
await call("ptpp.content.search", { tabId: 3, snapshotId: "snap-1", itemKey: "snap-1:torrent:0" });
assert.ok(calls.some((c) => c.type === "executePtpCommand" && c.data.command === "browser.search" && c.data.input.keyword === fakeTorrent.title));
await call("ptpp.content.search", { tabId: 3, snapshotId: "snap-1", itemKey: "snap-1:movie:0", titleIndex: 1, plan: "fixture" });
assert.ok(calls.some((c) => c.type === "executePtpCommand" && c.data.command === "browser.search" && c.data.input.keyword === "剧场版 Fixture" && c.data.input.plan === "fixture"), "movie title search uses the selected title");
await call("ptpp.content.search", { tabId: 3, snapshotId: "snap-1", itemKey: "snap-1:movie:0", externalId: "imdb" });
assert.ok(calls.some((c) => c.type === "executePtpCommand" && c.data.command === "browser.search" && c.data.input.keyword === "imdb|tt1234567"), "movie external-ID search uses the validated provider identifier");
const browserSearch = await call("ptpp.browser.search_selection", { keyword: "K-On", plan: "fixture" });
assert.equal((browserSearch as any).status, "executed");
assert.ok(calls.some((c) => c.type === "executePtpCommand" && c.data.command === "browser.search" && c.data.input.keyword === "K-On" && c.data.input.plan === "fixture"), "browser selection search delegates to the shared search command");
const movieSearch = await call("ptpp.browser.search_movie", { provider: "imdb", externalId: "tt1234567", plan: "fixture" });
assert.equal((movieSearch as any).status, "executed");
assert.ok(calls.some((c) => c.type === "executePtpCommand" && c.data.command === "browser.search" && c.data.input.keyword === "imdb|tt1234567" && c.data.input.plan === "fixture"), "browser movie search delegates validated external IDs to the shared search command");
await assert.rejects(() => call("ptpp.browser.search_movie", { provider: "imdb", externalId: "javascript:alert(1)" }));
const browserOpen = await call("ptpp.browser.open_options", { path: "/search-entity" });
assert.equal((browserOpen as any).status, "executed");
assert.ok(calls.some((c) => c.type === "executePtpCommand" && c.data.command === "browser.open_options" && c.data.input.path === "/search-entity"), "browser options navigation delegates to the shared internal route command");
contentReady = false;
const stale: any = await call("ptpp.content.download", refs);
assert.equal(stale.status, "conflict", "navigation/closed content cannot be downloaded with stale references");
console.log("Content MCP capability projection and confirmation tests passed.");
