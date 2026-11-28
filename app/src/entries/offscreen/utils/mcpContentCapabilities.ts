import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IDownloadTorrentOption, IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import { redactMcpText } from "@/shared/mcpRedaction.ts";
import { resolveSiteDownloadTarget } from "@/shared/downloadTarget.ts";
import { McpConfirmationStore } from "./mcpConfirmation.ts";

type Json = Record<string, any>;
type Send = (type: string, data?: any) => Promise<any>;
type Handler = (input: unknown, request?: IMcpToolRequest) => Promise<unknown>;
const id = { type: "string", minLength: 1, maxLength: 200 };
const tab = { type: "integer", minimum: 0 };
const keys = { type: "array", items: id, minItems: 1, maxItems: 100, uniqueItems: true };
const object = (properties: Json, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const refSchema = { tabId: tab, snapshotId: id, itemKeys: keys };
// Keep browser.open_options aligned with the shared command's fixed route
// allow-list.  A free-form path here would be rejected only after the MCP
// request crossed the bridge, and would make the capability schema promise
// less than the actual command can execute.
const optionPaths = [
  "/",
  "/my-data",
  "/my-client",
  "/search-entity",
  "/search-result-snapshot",
  "/download-history",
  "/my-collection",
  "/keep-upload-task",
  "/set-downloader",
  "/set-base",
  "/set-site",
  "/set-download-paths",
  "/set-search-solution",
  "/set-backup",
  "/logger",
  "/technology-stack",
  "/special-thank",
] as const;
function record(raw: unknown): Json { if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected object"); return raw as Json; }
function string(value: unknown): string { if (typeof value !== "string" || !value.trim() || value.length > 200) throw new Error("Invalid reference"); return value.trim(); }
function linkValue(value: unknown): string { if (typeof value !== "string" || !value.trim() || value.length > 4096) throw new Error("Invalid HTTP link"); return value.trim(); }
function tabId(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error("tabId required"); return Number(value); }
function refs(raw: unknown) { const v = record(raw); if (!Array.isArray(v.itemKeys) || !v.itemKeys.length || v.itemKeys.length > 100) throw new Error("Select 1-100 items"); return { tabId: tabId(v.tabId), snapshotId: string(v.snapshotId), itemKeys: [...new Set(v.itemKeys.map(string))] }; }
function safeContext(value: Json) {
  const toolbar = value.toolbar ?? {};
  return { status: value.status, instanceId: value.instanceId, pageType: value.pageType, siteId: value.siteId, socialSite: value.socialSite, snapshotId: value.snapshotId, selectedItemKeys: value.selectedItemKeys ?? [], toolbar: { dockSide: toolbar.dockSide, edgeOffset: toolbar.edgeOffset, verticalRatio: toolbar.verticalRatio } };
}
function safeTorrent(item: Json) {
  const torrent = item.torrent ?? {};
  const result: Json = { itemKey: item.itemKey, siteId: torrent.site, title: redactMcpText(torrent.title, 500) };
  for (const field of ["size", "seeders", "leechers", "completed", "time", "status"]) if (typeof torrent[field] === "number" && Number.isFinite(torrent[field])) result[field] = torrent[field];
  if (typeof torrent.subTitle === "string") result.subTitle = redactMcpText(torrent.subTitle, 500);
  return result;
}
function safeMovie(item: Json) {
  const movie = item.movie ?? {};
  const externalIds: Json = {};
  for (const name of ["imdb", "douban", "tmdb", "bangumi"]) if (/^(tt)?\d+$/.test(String(movie.external_ids?.[name] ?? ""))) externalIds[name] = String(movie.external_ids[name]);
  return { itemKey: item.itemKey, titles: (Array.isArray(movie.titles) ? movie.titles : []).slice(0, 30).map((title: unknown) => redactMcpText(String(title), 300)), id: /^(tt)?\d+$/.test(String(movie.id ?? "")) ? String(movie.id) : undefined, externalIds };
}

export function createMcpContentCapabilities(send: Send, options: { confirmationStore: McpConfirmationStore }) {
  const descriptors: IMcpCapabilityDescriptor[] = [];
  const handlers = new Map<TMcpCapabilityName, Handler>();
  const pending = new Map<string, string>();
  const register = (name: string, kind: "query" | "action", description: string, schema: Json, handler: Handler, confirmation: "none" | "required" = "none") => {
    const id = name as TMcpCapabilityName;
    descriptors.push({ id, version: 1, kind, description, inputSchema: schema, outputSchema: { type: "object" }, sensitivity: "private", confirmation, maxResultBytes: 131_072 }); handlers.set(id, handler);
  };
  const page = async (tab: number, input: Json): Promise<Json> => (await send("requestContentPage", { tabId: tab, input })) ?? { status: "unavailable" };
  const resolve = async (input: ReturnType<typeof refs>) => await page(input.tabId, { action: "resolve", snapshotId: input.snapshotId, itemKeys: input.itemKeys });
  const guarded = async (capability: string, input: Json, request: IMcpToolRequest | undefined, summary: string, fingerprint: string, run: () => Promise<unknown>) => {
    const approved = request?.confirmationToken ? options.confirmationStore.consume(request.confirmationToken, capability, input) : undefined;
    if (!approved) {
      if (request?.confirmationToken) return { status: "conflict", reason: "confirmation_expired_or_used" };
      const proposal = options.confirmationStore.create(capability, input, summary, [{ path: "selection", after: summary }]);
      pending.set(proposal.confirmationId, fingerprint);
      while (pending.size > 100) pending.delete(pending.keys().next().value!);
      return { status: "confirmation_required", ...proposal, requiresConfirmation: true };
    }
    const expected = pending.get(approved.confirmationId); pending.delete(approved.confirmationId);
    if (!expected || expected !== fingerprint) return { status: "conflict", reason: "content_or_download_target_changed" };
    return await run();
  };
  register("ptpp.browser.tabs", "query", "列出已启用 PTPP 工具栏的网页标签；只返回 tabId 和站点/页面类型，不读取地址或 DOM。", object({}), async () => {
    const result = await send("listContentTabs"); return { items: (result?.items ?? []).map((item: Json) => ({ tabId: item.tabId, active: item.active === true, ...safeContext(item) })) };
  });
  register("ptpp.content.context", "query", "读取明确 tabId 的工具栏类型、选择状态和位置；页面未加载/已关闭会明确返回。", object({ tabId: tab }, ["tabId"]), async (raw) => safeContext(await page(tabId(record(raw).tabId), { action: "context" })));
  register("ptpp.content.parse", "query", "用 PTPP 现有解析器解析明确标签的详情、列表或影片页，返回短期本地引用和安全字段。翻页/导航后须重新解析。", object({ tabId: tab, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, ["tabId"]), async (raw) => {
    const value = record(raw); const result = await page(tabId(value.tabId), { action: "parse" });
    if (result.status !== "ready") return result;
    const offset = Number.isInteger(value.offset) ? Math.max(0, value.offset) : 0;
    const limit = Number.isInteger(value.limit) ? Math.max(1, Math.min(100, value.limit)) : 50;
    return { ...safeContext(result), keywords: redactMcpText(typeof result.keywords === "string" ? result.keywords : "", 500), total: result.items?.length ?? 0, offset, limit, items: (result.items ?? []).slice(offset, offset + limit).map(safeTorrent), movies: (result.movieItems ?? []).slice(0, 100).map(safeMovie) };
  });
  register("ptpp.content.selection", "action", "设置内容页高级列表的选中项或全选/取消/有做种/未做种筛选；只改变选择，不下载。", object({ tabId: tab, snapshotId: id, itemKeys: { ...keys, minItems: 0 }, mode: { enum: ["all", "none", "seeding", "not_seeding"] } }, ["tabId", "snapshotId"]), async (raw) => {
    const v = record(raw); if (v.mode !== undefined && !["all", "none", "seeding", "not_seeding"].includes(v.mode)) throw new Error("Invalid selection mode");
    const itemKeys = Array.isArray(v.itemKeys) ? v.itemKeys.map(string) : [];
    if (itemKeys.length > 5000) throw new Error("Too many selection items");
    return await page(tabId(v.tabId), { action: "selection", snapshotId: string(v.snapshotId), itemKeys, selectionMode: v.mode });
  });
  const plan = async (raw: unknown) => {
    const v = record(raw); const input = { ...refs(raw), ...(v.downloaderId !== undefined ? { downloaderId: string(v.downloaderId) } : {}) };
    const content = await resolve(input); if (content.status !== "ready") return { error: content, input };
    if (content.items.length !== input.itemKeys.length) return { error: { status: "invalid", reason: "torrent_selection_required" }, input };
    const metadata = await send("getExtStorage", "metadata") as IMetadataPiniaStorageSchema;
    const items: IDownloadTorrentOption[] = [];
    for (const { torrent } of content.items) {
      const target = input.downloaderId === "local" ? { downloaderId: "local", requiresSelection: false, savePath: "", label: "", autoStart: true, downloader: undefined } : resolveSiteDownloadTarget(metadata, torrent.site || content.siteId, input.downloaderId);
      if (target.requiresSelection || !target.downloaderId) return { error: { status: "invalid", reason: "download_target_required" }, input };
      items.push({ torrent, downloaderId: target.downloaderId, addTorrentOptions: { localDownload: true, savePath: target.savePath, label: target.label, addAtPaused: !target.autoStart, advanceAddTorrentOptions: target.downloader?.advanceAddTorrentOptions ?? {} } });
    }
    return { input, items, fingerprint: JSON.stringify(items), summary: { count: items.length, targets: [...new Set(items.map((item) => item.downloaderId))], directoriesConfigured: items.map((item) => Boolean(item.addTorrentOptions?.savePath)) } };
  };
  const downloadSchema = object({ ...refSchema, downloaderId: id }, ["tabId", "snapshotId", "itemKeys"]);
  register("ptpp.content.download_prepare", "query", "预检内容页所选种子的默认或指定下载器，沿用站点绑定优先级；不下载，不返回链接或目录。", downloadSchema, async (raw) => { const p = await plan(raw); return p.error ?? { status: "ready", ...p.summary }; });
  register("ptpp.content.download", "action", "把内容页已解析的种子引用推送到默认/指定下载器或 local；确认后调用共享下载入口。", downloadSchema, async (raw, request) => {
    const p = await plan(raw); if (p.error) return p.error;
    return guarded("ptpp.content.download", p.input, request, `下载 ${p.items!.length} 个内容页种子`, p.fingerprint!, async () => await send("executePtpCommand", { command: "downloads.submit", input: { items: p.items }, source: "mcp" }));
  }, "required");
  const linkSchema = object({ link: { type: "string", minLength: 8, maxLength: 4096, pattern: "^https?://" }, downloaderId: id }, ["link"]);
  register("ptpp.browser.push_link", "action", "把用户明确提供的 HTTP(S) 下载链接推送到默认或指定下载器；链接只在扩展本地消费，不返回 MCP。", linkSchema, async (raw, request) => {
    const value = record(raw);
    const link = linkValue(value.link);
    let parsed: URL;
    try { parsed = new URL(link); } catch { return { status: "invalid", reason: "http_link_required" }; }
    if (!["http:", "https:"].includes(parsed.protocol)) return { status: "invalid", reason: "http_link_required" };
    const metadata = await send("getExtStorage", "metadata") as IMetadataPiniaStorageSchema;
    const siteId = metadata?.siteHostMap?.[parsed.host];
    const requestedDownloader = value.downloaderId === undefined ? undefined : string(value.downloaderId);
    if (requestedDownloader === "local") return { status: "invalid", reason: "local_download_not_available_for_browser_link" };
    const target = resolveSiteDownloadTarget(metadata, siteId, requestedDownloader);
    if (target.requiresSelection || !target.downloaderId) return { status: "invalid", reason: "download_target_required" };
    const torrent = { link, ...(siteId ? { site: siteId } : {}) } as IDownloadTorrentOption["torrent"];
    // Keep the original choice, not the resolved default, in the approval.
    // On confirmation resolve it again so changed site/default routing is a
    // conflict instead of silently pinning yesterday's downloader.
    const input = { link, ...(requestedDownloader ? { downloaderId: requestedDownloader } : {}) };
    const addTorrentOptions = { localDownload: true, savePath: target.savePath, label: target.label, addAtPaused: !target.autoStart, advanceAddTorrentOptions: target.downloader?.advanceAddTorrentOptions ?? {} };
    const fingerprint = JSON.stringify([link, siteId, target.downloaderId, addTorrentOptions]);
    return guarded("ptpp.browser.push_link", input, request, "推送浏览器链接到下载器", fingerprint, async () => await send("executePtpCommand", {
      command: "downloads.submit",
      input: { items: [{ torrent, downloaderId: target.downloaderId, addTorrentOptions }] },
      source: "mcp",
    }));
  }, "required");
  register("ptpp.content.copy_links", "action", "把所选种子下载链接复制到该页面的本机剪贴板；链接不返回 MCP。需明确确认，剪贴板不可用会返回失败。", object(refSchema, ["tabId", "snapshotId", "itemKeys"]), async (raw, request) => {
    const input = refs(raw); const result = await resolve(input); if (result.status !== "ready") return result;
    return guarded("ptpp.content.copy_links", input, request, `复制 ${input.itemKeys.length} 个种子链接到本机剪贴板`, JSON.stringify(result.items), async () => await page(input.tabId, { action: "copy_links", ...input }));
  }, "required");
  register("ptpp.content.collection", "action", "切换内容页一个种子的收藏状态；复用收藏 command，需明确确认。", object(refSchema, ["tabId", "snapshotId", "itemKeys"]), async (raw, request) => {
    const input = refs(raw); if (input.itemKeys.length !== 1) throw new Error("Select one torrent");
    const result = await resolve(input); if (result.status !== "ready") return result;
    const torrent = result.items?.[0]?.torrent; if (!torrent) return { status: "invalid" };
    const existing = await send("getPtppCollectionItem", torrent.url || torrent.link);
    return guarded("ptpp.content.collection", input, request, existing ? "取消该种子的收藏" : "收藏该种子", JSON.stringify([torrent, Boolean(existing)]), async () => {
      const changed = await send("executePtpCommand", { command: "collections.toggle", input: { torrent, detailUrl: torrent.url || torrent.link }, source: "mcp" });
      return { status: "executed", collected: changed.collected === true };
    });
  }, "required");
  register("ptpp.content.search", "action", "从内容页种子或影片引用发起快捷搜索并展示到搜索结果页；影片可选标题索引或外部 ID。", object({ tabId: tab, snapshotId: id, itemKey: id, titleIndex: { type: "integer", minimum: 0 }, externalId: { enum: ["imdb", "douban", "tmdb", "bangumi", "provider"] }, plan: id }, ["tabId", "snapshotId", "itemKey"]), async (raw) => {
    const v = record(raw); const input = { tabId: tabId(v.tabId), snapshotId: string(v.snapshotId), itemKeys: [string(v.itemKey)] };
    const result = await resolve(input); if (result.status !== "ready") return result;
    let keyword = result.items?.[0]?.torrent?.title;
    const movie = result.movieItems?.[0]?.movie;
    if (movie) {
      if (v.externalId) { const provider = v.externalId === "provider" ? result.socialSite : v.externalId; const external = v.externalId === "provider" ? movie.id : movie.external_ids?.[provider]; if (!external || !/^(tt)?\d+$/.test(String(external))) return { status: "not_found", reason: "movie_id_unavailable" }; keyword = `${provider}|${external}`; }
      else keyword = movie.titles?.[Number.isInteger(v.titleIndex) ? v.titleIndex : 0];
    }
    if (typeof keyword !== "string" || !keyword.trim()) return { status: "not_found", reason: "search_keyword_unavailable" };
    return await send("executePtpCommand", { command: "browser.search", input: { keyword, plan: v.plan === undefined ? "default" : string(v.plan) }, source: "mcp" });
  });
  register("ptpp.browser.search_selection", "action", "按用户给定关键词和搜索方案执行右键划词/地址栏搜索的等价操作，并显示搜索页。", object({ keyword: { type: "string", minLength: 1, maxLength: 500 }, plan: id }, ["keyword"]), async (raw) => { const v = record(raw); return await send("executePtpCommand", { command: "browser.search", input: { keyword: v.keyword, plan: v.plan }, source: "mcp" }); });
  register("ptpp.browser.search_movie", "action", "按影片标题或已验证的外部影片 ID 发起搜索并展示搜索结果页；不接受任意 URL。", object({ title: { type: "string", minLength: 1, maxLength: 500 }, provider: { enum: ["imdb", "douban", "tmdb", "bangumi"] }, externalId: { type: "string", minLength: 1, maxLength: 100 }, plan: id }), async (raw) => {
    const value = record(raw);
    const title = typeof value.title === "string" ? value.title.trim() : "";
    const provider = typeof value.provider === "string" ? value.provider : "";
    const externalId = typeof value.externalId === "string" ? value.externalId.trim() : "";
    const validExternalId = provider === "imdb" ? /^(?:tt)?\d+$/i.test(externalId) : ["douban", "tmdb", "bangumi"].includes(provider) && /^\d+$/.test(externalId);
    if (!title && !validExternalId) throw new Error("movie title or a valid external ID is required");
    const keyword = validExternalId ? `${provider}|${externalId}` : title;
    return await send("executePtpCommand", { command: "browser.search", input: { keyword, plan: typeof value.plan === "string" ? value.plan : "default" }, source: "mcp" });
  });
  register("ptpp.browser.open_options", "action", "打开指定 PTPP 页面；不接受外部 URL。", object({ path: { enum: optionPaths } }, ["path"]), async (raw) => {
    const value = record(raw);
    if (typeof value.path !== "string" || !optionPaths.includes(value.path as (typeof optionPaths)[number])) throw new Error("Unsupported options page");
    return await send("executePtpCommand", { command: "browser.open_options", input: { path: value.path }, source: "mcp" });
  });
  register("ptpp.content.toolbar_position", "action", "调整明确页面的工具栏停靠方向或恢复垂直居中，并同步已有工具栏设置。", object({ tabId: tab, dockSide: { enum: ["left", "right"] }, reset: { type: "boolean" } }, ["tabId"]), async (raw, request) => {
    const v = record(raw); const input: Json = { tabId: tabId(v.tabId), reset: v.reset === true };
    if (v.dockSide !== undefined) { if (!["left", "right"].includes(v.dockSide)) throw new Error("Invalid dock side"); input.dockSide = v.dockSide; }
    const context = await page(input.tabId, { action: "context" }); if (context.status !== "ready") return context;
    return guarded("ptpp.content.toolbar_position", input, request, "修改工具栏停靠位置", JSON.stringify([context.instanceId, context.toolbar]), async () => await page(input.tabId, { action: "toolbar_position", ...input }));
  }, "required");
  return { descriptors, handlers };
}
