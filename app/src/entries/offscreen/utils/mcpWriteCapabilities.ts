import { getReseedItemsSignature, type IMcpCapabilityDescriptor, type TMcpCapabilityName, type IMcpToolRequest } from "@/shared/mcpBridge.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { McpConfirmationStore } from "./mcpConfirmation.ts";
import { redactMcpText } from "@/shared/mcpRedaction.ts";
import { resolveSiteDownloadTarget } from "@/shared/downloadTarget.ts";
import type { IDownloadTorrentOption, IKeepUploadTask, IKeepUploadTaskDownloadOptions, IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import { getReseedTaskRevision, getReseedTaskRevisions, getReseedTargetRevision, reseedBaseTarget } from "@/shared/reseedRevision.ts";
import { projectBackupFile } from "./mcpBackupProjection.ts";

type JsonObject = Record<string, unknown>;
type Handler = (input: unknown, request?: IMcpToolRequest) => Promise<unknown>;

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});
const id = { type: "string", minLength: 1, maxLength: 240 };
const ids = { type: "array", items: id, minItems: 1, maxItems: 100 };
const retrySchema = objectSchema({
  downloadIds: ids,
  downloaderId: id,
  savePath: { type: "string", maxLength: 500 },
  label: { type: "string", maxLength: 200 },
  autoStart: { type: "boolean" },
  intervalSeconds: { type: "integer", minimum: 0, maximum: 86_400 },
}, ["downloadIds"]);
const downloaderTorrentBatchProperties = {
  downloaderId: id,
  // `torrentId` remains accepted for clients that only control one task.
  torrentId: id,
  torrentIds: { type: "array", items: id, minItems: 1, maxItems: 100 },
};
const downloaderTorrentBatchSchema = objectSchema(downloaderTorrentBatchProperties, ["downloaderId"]);
const downloaderTorrentDeleteSchema = objectSchema({
  ...downloaderTorrentBatchProperties,
  removeData: { type: "boolean" },
}, ["downloaderId"]);

function record(input: unknown): JsonObject {
  return input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
}
function stringValue(input: unknown, key: string, max = 240): string {
  const value = record(input)[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value.trim().slice(0, max);
}
function boolValue(input: unknown, key: string, fallback = false): boolean {
  const value = record(input)[key];
  return typeof value === "boolean" ? value : fallback;
}
function safeSummary(input: unknown): unknown {
  if (typeof input === "string") return redactMcpText(input, 180);
  if (Array.isArray(input)) return input.slice(0, 20).map(safeSummary);
  if (input && typeof input === "object") {
    return Object.fromEntries(Object.entries(input as JsonObject).slice(0, 20).map(([key, value]) => [key, safeSummary(value)]));
  }
  return input;
}

interface DownloaderTorrentInput {
  downloaderId: string;
  torrentIds: string[];
  removeData: boolean;
}

/** Normalize the legacy single-task input and the batch form to one stable
 * confirmation fingerprint.  This prevents a token approved for one set of
 * tasks from being reused for a different set. */
function downloaderTorrentInput(raw: unknown, allowRemoveData: boolean): DownloaderTorrentInput {
  const value = record(raw);
  const downloaderId = stringValue(value, "downloaderId", 160);
  const candidates: string[] = [];
  if (typeof value.torrentId === "string" && value.torrentId.trim()) candidates.push(value.torrentId.trim());
  if (Array.isArray(value.torrentIds)) {
    for (const item of value.torrentIds) if (typeof item === "string" && item.trim()) candidates.push(item.trim());
  }
  const torrentIds = [...new Set(candidates.map((item) => item.slice(0, 240)))];
  if (!torrentIds.length) throw new Error("torrentId or torrentIds is required");
  if (torrentIds.length > 100) throw new Error("torrentIds must contain 1 to 100 items");
  const removeData = allowRemoveData ? boolValue(value, "removeData") : false;
  return { downloaderId, torrentIds, removeData };
}

function clientTorrentRows(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  const data = (value as JsonObject).data;
  return Array.isArray(data) ? data : [];
}

function clientTorrentIdSet(value: unknown): Set<string> {
  const ids = new Set<string>();
  for (const item of clientTorrentRows(value)) {
    if (!item || typeof item !== "object") continue;
    const candidate = (item as JsonObject).id ?? (item as JsonObject).hash;
    if (candidate !== undefined && candidate !== null) ids.add(String(candidate));
  }
  return ids;
}

async function missingDownloaderTorrentIds(sendMessage: TMcpMessage, downloaderId: string, torrentIds: string[]): Promise<string[]> {
  const list = await sendMessage("getClientTorrents", downloaderId);
  const existing = clientTorrentIdSet(list);
  return torrentIds.filter((torrentId) => !existing.has(torrentId));
}

function clientOperationSucceeded(value: unknown): boolean {
  if (value === true) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as JsonObject;
  return item.success === true || item.status === "success" || item.status === "completed" || item.status === "ok";
}

function collectionItemKey(item: JsonObject, index: number): string {
  const site = typeof item.siteId === "string" ? item.siteId : "site";
  const title = typeof item.title === "string" ? redactMcpText(item.title, 180) : "item";
  const time = typeof item.time === "number" && Number.isFinite(item.time) ? item.time : index;
  // Keep the same opaque identity derivation as the read projection. Hashing
  // the local link/id means edits to a title do not redirect an action to a
  // different collection item, while the link itself never leaves the
  // extension.
  const explicit = typeof item.id === "string" && item.id.trim()
    ? item.id.trim()
    : typeof item.link === "string" && item.link.trim()
      ? item.link.trim()
      : undefined;
  const source = explicit ?? `${site}|${title}|${time}`;
  let hash = 2166136261;
  for (let i = 0; i < source.length; i += 1) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return `item-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function legacyCollectionItemKey(item: JsonObject, index: number): string {
  const site = typeof item.siteId === "string" ? item.siteId : "site";
  const title = typeof item.title === "string" ? redactMcpText(item.title, 180) : "item";
  const time = typeof item.time === "number" && Number.isFinite(item.time) ? item.time : index;
  const source = `${site}|${title}|${time}`;
  let hash = 2166136261;
  for (let i = 0; i < source.length; i += 1) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return `item-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function matchesCollectionItemKey(item: JsonObject, index: number, key: string): boolean {
  return collectionItemKey(item, index) === key || legacyCollectionItemKey(item, index) === key;
}

interface Options { confirmationStore: McpConfirmationStore }

/**
 * Confirmation-bound write commands for the first page-action batch. The
 * handlers call existing ProtocolMap messages; they never duplicate storage
 * or downloader logic. Inputs may contain opaque item IDs, while returned
 * values are intentionally summaries rather than raw storage records.
 */
export function createMcpWriteCapabilities(sendMessage: TMcpMessage, options: Options): IMcpBusinessRegistry {
  const definitions: Array<{ id: TMcpCapabilityName; description: string; inputSchema: Record<string, unknown> }> = [
    { id: "ptpp.sites.open", description: "打开选定站点或全部可用站点页面；必须明确确认。", inputSchema: objectSchema({ siteIds: { type: "array", items: id, maxItems: 100 } }) },
    { id: "ptpp.snapshots.rename", description: "修改搜索快照名称；必须明确确认。", inputSchema: objectSchema({ snapshotId: id, name: { type: "string", minLength: 1, maxLength: 240 } }, ["snapshotId", "name"]) },
    { id: "ptpp.snapshots.clear", description: "清空全部搜索快照；必须明确确认。", inputSchema: objectSchema({}) },
    { id: "ptpp.collections.remove", description: "删除一个或多个收藏项目；必须明确确认。", inputSchema: objectSchema({ itemKeys: ids }, ["itemKeys"]) },
    { id: "ptpp.collections.update", description: "修改收藏项目标题、副标题或影片 ID；必须明确确认。", inputSchema: objectSchema({ itemKey: id, patch: { type: "object", properties: { title: { type: "string", maxLength: 240 }, subTitle: { type: "string", maxLength: 240 }, imdbId: { type: "string", maxLength: 32 }, movieInfo: { type: "object" } }, additionalProperties: false } }, ["itemKey", "patch"]) },
    { id: "ptpp.collections.clear", description: "清空全部收藏项目；必须明确确认。", inputSchema: objectSchema({}) },
    { id: "ptpp.collections.group_create", description: "创建收藏分组；必须明确确认。", inputSchema: objectSchema({ name: { type: "string", minLength: 1, maxLength: 120 }, color: { type: "string", maxLength: 32 }, description: { type: "string", maxLength: 240 } }, ["name"]) },
    { id: "ptpp.collections.group_update", description: "修改收藏分组名称或描述；必须明确确认。", inputSchema: objectSchema({ groupId: id, patch: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 120 }, color: { type: "string", maxLength: 32 }, description: { type: "string", maxLength: 240 } }, additionalProperties: false } }, ["groupId", "patch"]) },
    { id: "ptpp.collections.group_delete", description: "删除收藏分组；必须明确确认。", inputSchema: objectSchema({ groupId: id }, ["groupId"]) },
    { id: "ptpp.collections.group_assign", description: "把收藏项目加入或移出分组；必须明确确认。", inputSchema: objectSchema({ itemKey: id, groupId: id, assigned: { type: "boolean" } }, ["itemKey", "groupId", "assigned"]) },
    { id: "ptpp.collections.group_default", description: "设置默认收藏分组；必须明确确认。", inputSchema: objectSchema({ groupId: id }, ["groupId"]) },
    { id: "ptpp.download_history.delete", description: "删除一条下载历史；必须明确确认。", inputSchema: objectSchema({ downloadId: id }, ["downloadId"]) },
    { id: "ptpp.download_history.clear", description: "清空下载历史；必须明确确认。", inputSchema: objectSchema({}) },
    { id: "ptpp.download_history.retry", description: "按当前站点绑定或默认下载器策略重新排队下载历史；必须明确确认。", inputSchema: retrySchema },
    { id: "ptpp.reseed.delete", description: "删除一个或多个辅种任务；必须明确确认。", inputSchema: objectSchema({ taskId: id, taskIds: { type: "array", items: id, minItems: 1, maxItems: 100 } }) },
    { id: "ptpp.reseed.clear", description: "清空全部辅种任务；必须明确确认。", inputSchema: objectSchema({}) },
    { id: "ptpp.reseed.update", description: "修改辅种任务的下载器、保存目录或标签；必须明确确认。", inputSchema: objectSchema({ taskId: id, downloaderId: id, savePath: { type: "string", maxLength: 500 }, label: { type: "string", maxLength: 200 }, autoStart: { type: "boolean" } }, ["taskId"]) },
    { id: "ptpp.reseed.set_base", description: "切换辅种任务的基准种子并同步任务摘要；必须明确确认。", inputSchema: objectSchema({ taskId: id, itemIndex: { type: "integer", minimum: 0, maximum: 100 } }, ["taskId", "itemIndex"]) },
    { id: "ptpp.reseed.send", description: "推送辅种任务的基准、其余或全部种子；必须明确确认。", inputSchema: objectSchema({ taskId: id, mode: { type: "string", enum: ["base", "others", "all"] } }, ["taskId", "mode"]) },
    { id: "ptpp.reseed.copy_links", description: "将指定辅种任务中的种子链接复制到本机剪贴板；链接不会返回 MCP。必须明确确认。", inputSchema: objectSchema({ taskId: id }, ["taskId"]) },
    { id: "ptpp.downloaders.pause", description: "暂停下载器中的一个或多个任务；必须明确确认。", inputSchema: downloaderTorrentBatchSchema },
    { id: "ptpp.downloaders.resume", description: "继续下载器中的一个或多个任务；必须明确确认。", inputSchema: downloaderTorrentBatchSchema },
    { id: "ptpp.downloaders.delete", description: "删除下载器中的一个或多个任务，可选择同时删除已下载文件；必须明确确认。", inputSchema: downloaderTorrentDeleteSchema },
    { id: "ptpp.backups.run", description: "启动指定备份服务器的手动备份；必须明确确认。", inputSchema: objectSchema({ backupServerId: id }, ["backupServerId"]) },
    { id: "ptpp.backups.cancel_retry", description: "取消指定备份服务器的待重试任务；必须明确确认。", inputSchema: objectSchema({ backupServerId: id }, ["backupServerId"]) },
    { id: "ptpp.backups.delete", description: "删除一个或多个已列出的远程备份文件；必须明确确认。", inputSchema: objectSchema({ backupServerId: id, fileKey: id, fileKeys: { type: "array", items: id, minItems: 1, maxItems: 100 } }, ["backupServerId"]) },
    { id: "ptpp.backups.cleanup", description: "按已生成的备份清理预览删除选定文件；必须明确确认。", inputSchema: objectSchema({ backupServerId: id, previewToken: id, fileKeys: ids, includeLegacyOnce: { type: "boolean" } }, ["backupServerId", "previewToken", "fileKeys"]) },
    { id: "ptpp.backups.cleanup_resume", description: "继续一个中断的备份清理任务；必须明确确认。", inputSchema: objectSchema({ backupServerId: id, runId: id }, ["backupServerId", "runId"]) },
  ];
  const descriptors: IMcpCapabilityDescriptor[] = definitions.map(({ id: capability, description, inputSchema }) => ({
    id: capability, version: 1, kind: "action", sensitivity: "private", description, confirmation: "required", inputSchema,
    outputSchema: { type: "object" }, maxResultBytes: 32_768,
  }));
  const handlers = new Map<TMcpCapabilityName, Handler>();

  const pendingReseedRevisions = new Map<string, string>();
  const guarded = async (capability: TMcpCapabilityName, input: JsonObject, request: IMcpToolRequest | undefined, summary: string, diff: unknown, run: () => Promise<unknown>, revision?: string) => {
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? options.confirmationStore.consume(token, capability, input) : undefined;
    if (!approved) {
      const pending = options.confirmationStore.create(capability, input, summary, diff);
      if (revision !== undefined) {
        pendingReseedRevisions.set(pending.confirmationId, revision);
        while (pendingReseedRevisions.size > 100) pendingReseedRevisions.delete(pendingReseedRevisions.keys().next().value!);
      }
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, requiresConfirmation: true };
    }
    if (revision !== undefined) {
      const expected = pendingReseedRevisions.get(approved.confirmationId);
      pendingReseedRevisions.delete(approved.confirmationId);
      if (expected !== revision) return { status: "conflict", capability, reason: "reseed task or download target changed" };
    }
    try {
      const result = await run();
      return { status: "executed", capability, result: safeSummary(result) };
    } catch (error) {
      return { status: "failed", capability, error: revision !== undefined ? "辅种操作未完成，请检查任务状态。" : error instanceof Error ? error.message.slice(0, 240) : "operation failed" };
    }
  };

  handlers.set("ptpp.sites.open", async (raw, request) => {
    const value = record(raw);
    const siteIds = Array.isArray(value.siteIds)
      ? [...new Set(value.siteIds.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().slice(0, 240)))]
      : [];
    if (siteIds.length > 100) throw new Error("siteIds must contain at most 100 items");
    const sites = await sendMessage("getSiteList") as Array<{ id?: unknown; offline?: unknown }>;
    const available = new Set(sites.filter((site) => site.offline !== true && typeof site.id === "string").map((site) => site.id as string));
    const targets = siteIds.length ? siteIds.filter((siteId) => available.has(siteId)) : [...available];
    const input = { ...(siteIds.length ? { siteIds } : {}) };
    return guarded("ptpp.sites.open", input, request, siteIds.length ? "打开选定站点页面" : "打开全部可用站点页面", [{ path: "siteIds", before: siteIds.length ? siteIds : "全部可用站点", after: targets.length }], async () => {
      return await sendMessage("executePtpCommand", { command: "sites.open", input, source: "mcp" });
    });
  });

  handlers.set("ptpp.snapshots.rename", async (raw, request) => {
    const snapshotId = stringValue(raw, "snapshotId"); const name = stringValue(raw, "name", 240);
    const metadata = await sendMessage("getExtStorage", "metadata") as JsonObject;
    const snapshots = metadata?.snapshots && typeof metadata.snapshots === "object" ? metadata.snapshots as JsonObject : {};
    if (!Object.hasOwn(snapshots, snapshotId)) return { status: "not_found", snapshotId };
    const input = { snapshotId, name };
    return guarded("ptpp.snapshots.rename", input, request, "修改搜索快照名称", [{ path: "name", before: (snapshots[snapshotId] as JsonObject)?.name, after: name }], async () => { await sendMessage("executePtpCommand", { command: "snapshots.rename", input: { snapshotId, name }, source: "mcp" }); return { snapshotId, name }; });
  });
  handlers.set("ptpp.snapshots.clear", async (raw, request) => {
    const metadata = await sendMessage("getExtStorage", "metadata") as JsonObject;
    const snapshots = metadata?.snapshots && typeof metadata.snapshots === "object" ? metadata.snapshots as JsonObject : {};
    const count = Object.keys(snapshots).length;
    if (!count) return { status: "no_change", cleared: 0 };
    return guarded("ptpp.snapshots.clear", {}, request, "清空搜索快照", [{ path: "snapshots", before: count, after: 0 }], async () => { await sendMessage("executePtpCommand", { command: "snapshots.clear", input: {}, source: "mcp" }); return { cleared: count }; });
  });

  handlers.set("ptpp.collections.remove", async (raw, request) => {
    const value = record(raw); const keys = Array.isArray(value.itemKeys) ? value.itemKeys.filter((item): item is string => typeof item === "string").slice(0, 100) : [];
    if (!keys.length) throw new Error("itemKeys is required");
    const state = await sendMessage("getPtppCollectionState") as JsonObject;
    const items = Array.isArray(state?.items) ? state.items : [];
    const links = keys.map((key) => {
    const index = items.findIndex((item, itemIndex) => item && typeof item === "object" && matchesCollectionItemKey(item as JsonObject, itemIndex, key));
      const item = index >= 0 ? items[index] as JsonObject : undefined;
      return typeof item?.link === "string" ? item.link : undefined;
    }).filter((link): link is string => Boolean(link));
    if (!links.length) return { status: "not_found", requested: keys.length };
    const input = { itemKeys: keys };
    return guarded("ptpp.collections.remove", input, request, "删除收藏项目", [{ path: "itemKeys", before: keys, after: "删除" }], async () => {
      await sendMessage("executePtpCommand", { command: "collections.remove", input: { links }, source: "mcp" }); return { removed: links.length };
    });
  });
  handlers.set("ptpp.collections.update", async (raw, request) => {
    const value = record(raw); const itemKey = stringValue(value, "itemKey");
    const rawPatch = value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? value.patch as JsonObject : {};
    const patch: JsonObject = {};
    for (const key of ["title", "subTitle", "imdbId"] as const) if (typeof rawPatch[key] === "string") patch[key] = String(rawPatch[key]).slice(0, key === "imdbId" ? 32 : 240);
    if (rawPatch.movieInfo && typeof rawPatch.movieInfo === "object" && !Array.isArray(rawPatch.movieInfo)) patch.movieInfo = safeSummary(rawPatch.movieInfo);
    if (!Object.keys(patch).length) throw new Error("patch must contain a supported collection field");
    const state = await sendMessage("getPtppCollectionState") as JsonObject; const items = Array.isArray(state?.items) ? state.items : [];
    const index = items.findIndex((item, itemIndex) => item && typeof item === "object" && matchesCollectionItemKey(item as JsonObject, itemIndex, itemKey));
    const link = index >= 0 && typeof (items[index] as JsonObject).link === "string" ? (items[index] as JsonObject).link as string : undefined;
    if (!link) return { status: "not_found", itemKey };
    const input = { itemKey, patch };
    return guarded("ptpp.collections.update", input, request, "修改收藏项目", [{ path: "itemKey", before: itemKey, after: safeSummary(patch) }], async () => { await sendMessage("executePtpCommand", { command: "collections.update", input: { link, patch }, source: "mcp" }); return { itemKey, changed: Object.keys(patch) }; });
  });
  handlers.set("ptpp.collections.clear", async (raw, request) => guarded("ptpp.collections.clear", {}, request, "清空收藏项目", [{ path: "items", before: "当前收藏", after: "空" }], async () => { await sendMessage("executePtpCommand", { command: "collections.clear", input: {}, source: "mcp" }); return { cleared: true }; }));
  handlers.set("ptpp.collections.group_create", async (raw, request) => {
    const value = record(raw); const name = stringValue(value, "name", 120); const input = { name, ...(typeof value.color === "string" ? { color: value.color.slice(0, 32) } : {}), ...(typeof value.description === "string" ? { description: value.description.slice(0, 240) } : {}) };
    return guarded("ptpp.collections.group_create", input, request, "创建收藏分组", [{ path: "group", before: undefined, after: safeSummary(input) }], async () => { await sendMessage("executePtpCommand", { command: "collections.group_create", input, source: "mcp" }); return { name }; });
  });
  handlers.set("ptpp.collections.group_update", async (raw, request) => { const value = record(raw); const groupId = stringValue(value, "groupId"); const patch = value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? value.patch as JsonObject : {}; const input = { groupId, patch: safeSummary(patch) as JsonObject }; return guarded("ptpp.collections.group_update", input, request, "修改收藏分组", [{ path: "group", before: groupId, after: safeSummary(patch) }], async () => { await sendMessage("executePtpCommand", { command: "collections.group_update", input: { groupId, patch }, source: "mcp" }); return { groupId }; }); });
  handlers.set("ptpp.collections.group_delete", async (raw, request) => { const groupId = stringValue(raw, "groupId"); return guarded("ptpp.collections.group_delete", { groupId }, request, "删除收藏分组", [{ path: "groupId", before: groupId, after: "删除" }], async () => { await sendMessage("executePtpCommand", { command: "collections.group_delete", input: { groupId }, source: "mcp" }); return { groupId }; }); });
  handlers.set("ptpp.collections.group_assign", async (raw, request) => { const value = record(raw); const itemKey = stringValue(value, "itemKey"); const groupId = stringValue(value, "groupId"); const assigned = boolValue(value, "assigned"); const state = await sendMessage("getPtppCollectionState") as JsonObject; const items = Array.isArray(state?.items) ? state.items : []; const index = items.findIndex((item, itemIndex) => item && typeof item === "object" && matchesCollectionItemKey(item as JsonObject, itemIndex, itemKey)); const link = index >= 0 && typeof (items[index] as JsonObject).link === "string" ? (items[index] as JsonObject).link as string : undefined; if (!link) return { status: "not_found", itemKey }; const input = { itemKey, groupId, assigned }; return guarded("ptpp.collections.group_assign", input, request, assigned ? "加入收藏分组" : "移出收藏分组", [{ path: "itemKey", before: itemKey, after: assigned ? groupId : "移出" }], async () => { await sendMessage("executePtpCommand", { command: "collections.group_assign", input: { link, groupId, assigned }, source: "mcp" }); return { itemKey, groupId, assigned }; }); });
  handlers.set("ptpp.collections.group_default", async (raw, request) => { const groupId = stringValue(raw, "groupId"); return guarded("ptpp.collections.group_default", { groupId }, request, "设置默认收藏分组", [{ path: "defaultGroupId", before: "当前默认", after: groupId }], async () => { await sendMessage("executePtpCommand", { command: "collections.group_default", input: { groupId }, source: "mcp" }); return { groupId }; }); });

  handlers.set("ptpp.download_history.delete", async (raw, request) => { const downloadId = stringValue(raw, "downloadId"); const history = await sendMessage("getDownloadHistory") as unknown[]; if (!history.some((item) => item && typeof item === "object" && String((item as JsonObject).id) === downloadId)) return { status: "not_found", downloadId }; return guarded("ptpp.download_history.delete", { downloadId }, request, "删除下载历史", [{ path: "downloadId", before: downloadId, after: "删除" }], async () => { await sendMessage("executePtpCommand", { command: "download_history.delete", input: { downloadId }, source: "mcp" }); return { downloadId }; }); });
  handlers.set("ptpp.download_history.clear", async (raw, request) => guarded("ptpp.download_history.clear", {}, request, "清空下载历史", [{ path: "history", before: "当前历史", after: "空" }], async () => { await sendMessage("executePtpCommand", { command: "download_history.clear", input: {}, source: "mcp" }); return { cleared: true }; }));
  const pendingRetryPlans = new Map<string, string>();
  handlers.set("ptpp.download_history.retry", async (raw, request) => {
    const value = record(raw);
    const downloadIds = Array.isArray(value.downloadIds) ? [...new Set(value.downloadIds.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().slice(0, 240)))] : [];
    if (!downloadIds.length || downloadIds.length > 100) throw new Error("downloadIds must contain 1 to 100 items");
    const downloaderId = value.downloaderId === undefined ? undefined : stringValue(value, "downloaderId", 160);
    const savePath = value.savePath === undefined ? undefined : String(value.savePath).slice(0, 500);
    const label = value.label === undefined ? undefined : String(value.label).slice(0, 200);
    const autoStart = value.autoStart === undefined ? undefined : value.autoStart;
    if (autoStart !== undefined && typeof autoStart !== "boolean") throw new Error("autoStart must be boolean");
    const intervalSeconds = value.intervalSeconds === undefined ? 0 : Number(value.intervalSeconds);
    if (!Number.isInteger(intervalSeconds) || intervalSeconds < 0 || intervalSeconds > 86_400) throw new Error("Invalid intervalSeconds");
    const input = { downloadIds, ...(downloaderId ? { downloaderId } : {}), ...(savePath !== undefined ? { savePath } : {}), ...(label !== undefined ? { label } : {}), ...(autoStart !== undefined ? { autoStart } : {}), intervalSeconds };
    const history = await sendMessage("getDownloadHistory") as unknown[];
    const stored = await sendMessage("getExtStorage", "metadata") as IMetadataPiniaStorageSchema;
    const failures: Array<{ downloadId: string; reason: string }> = [];
    const items: IDownloadTorrentOption[] = [];
    const successfulIds = new Set<string>();
    const targetFingerprintParts: string[] = [];
    const targetGroups = new Map<string, { downloaderId: string; source: string; reason: string; count: number; directoryConfigured: boolean }>();
    const sizeOf = (item: JsonObject) => typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0 ? item.size : typeof (item.torrent as JsonObject)?.size === "number" ? Number((item.torrent as JsonObject).size) : 0;
    for (const downloadId of downloadIds) {
      const historyItem = history.find((item) => item && typeof item === "object" && String((item as JsonObject).id) === downloadId) as JsonObject | undefined;
      const torrent = historyItem?.torrent && typeof historyItem.torrent === "object" && !Array.isArray(historyItem.torrent) ? historyItem.torrent as JsonObject : undefined;
      if (!historyItem || !torrent) { failures.push({ downloadId, reason: "not_found" }); continue; }
      const siteId = typeof historyItem.siteId === "string" ? historyItem.siteId : typeof torrent.site === "string" ? torrent.site : undefined;
      if (!siteId) { failures.push({ downloadId, reason: "missing_site" }); continue; }
      const target = downloaderId === "local"
        ? { downloaderId: "local", savePath: "", label: "", autoStart: true, source: "manual", reason: "manual-selection", requiresSelection: false }
        : resolveSiteDownloadTarget(stored, siteId, downloaderId as any);
      if (!target.downloaderId || target.requiresSelection) { failures.push({ downloadId, reason: target.reason || "target_selection_required" }); continue; }
      const addTorrentOptions = { addAtPaused: !(autoStart ?? target.autoStart), savePath: savePath ?? target.savePath ?? "", ...(label !== undefined ? { label } : (target.label ? { label: target.label } : {})) };
      items.push({ torrent: { ...torrent, site: siteId }, downloaderId: target.downloaderId, addTorrentOptions });
      successfulIds.add(downloadId);
      targetFingerprintParts.push(`${downloadId}|${target.downloaderId}|${target.savePath}|${target.label}|${target.autoStart}`);
      const groupKey = `${target.downloaderId}|${target.source}|${target.reason}|${Boolean(addTorrentOptions.savePath)}`;
      const group = targetGroups.get(groupKey) ?? { downloaderId: target.downloaderId, source: target.source, reason: target.reason, count: 0, directoryConfigured: Boolean(addTorrentOptions.savePath) };
      group.count++;
      targetGroups.set(groupKey, group);
    }
    const plan = { count: items.length, totalBytes: history.filter((item) => item && typeof item === "object" && successfulIds.has(String((item as JsonObject).id))).reduce<number>((sum, item) => sum + sizeOf(item as JsonObject), 0), targets: [...targetGroups.values()], failures: failures.length };
    const planFingerprint = JSON.stringify(targetFingerprintParts);
    if (failures.length) return { status: "partial", plan, failures };
    const capability = "ptpp.download_history.retry" as TMcpCapabilityName;
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? options.confirmationStore.consume(token, capability, input) : undefined;
    if (!approved) {
      const pending = options.confirmationStore.create(capability, input, `重新排队 ${items.length} 条下载历史`, [
        { path: "count", before: 0, after: items.length },
        { path: "totalBytes", before: 0, after: plan.totalBytes },
        { path: "targets", before: undefined, after: plan.targets },
      ]);
      pendingRetryPlans.set(pending.confirmationId, planFingerprint);
      while (pendingRetryPlans.size > 50) pendingRetryPlans.delete(pendingRetryPlans.keys().next().value!);
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, plan, requiresConfirmation: true };
    }
    const expected = pendingRetryPlans.get(approved.confirmationId);
    pendingRetryPlans.delete(approved.confirmationId);
    if (expected && expected !== planFingerprint) return { status: "conflict", message: "下载目标在确认后发生变化，请重新预检并确认。", plan };
    const result = await sendMessage("executePtpCommand", {
      command: "download_history.retry",
      input: { items, intervalSeconds },
      source: "mcp",
    }) as { batchId?: string; totalCount?: number; status?: string; pendingCount?: number } | undefined;
    return {
      status: result?.status === "partial_failure" ? "partial" : result?.status === "executed" ? "executed" : "queued",
      batchId: result?.batchId,
      queued: result?.totalCount ?? result?.pendingCount ?? items.length,
      targets: plan.targets,
    };
  });
  const readReseedTasks = async () => await sendMessage("getKeepUploadTasks") as IKeepUploadTask[];
  const readReseedMetadata = async () => await sendMessage("getExtStorage", "metadata") as IMetadataPiniaStorageSchema;
  const summarizeReseedTarget = (target: IKeepUploadTaskDownloadOptions) => ({
    downloaderId: target.downloaderId,
    directoryConfigured: Boolean(target.savePath),
    tagConfigured: Boolean(target.addTorrentOptions?.label),
    autoStart: target.addTorrentOptions?.addAtPaused === undefined ? undefined : !target.addTorrentOptions.addAtPaused,
  });
  handlers.set("ptpp.reseed.delete", async (raw, request) => {
    const value = record(raw);
    const parseTaskId = (item: unknown) => {
      if (typeof item !== "string" || !item.trim() || item.length > 240) throw new Error("Invalid reseed task ID");
      return item.trim();
    };
    if (value.taskIds !== undefined && !Array.isArray(value.taskIds)) throw new Error("taskIds must be an array");
    if (Array.isArray(value.taskIds) && value.taskIds.length > 100) throw new Error("At most 100 reseed tasks can be deleted per confirmed operation");
    const requested = Array.isArray(value.taskIds) ? value.taskIds.map(parseTaskId) : [];
    const fallback = value.taskId === undefined ? [] : [parseTaskId(value.taskId)];
    const taskIds = [...new Set([...requested, ...fallback])];
    if (!taskIds.length) throw new Error("taskId or taskIds is required");
    if (taskIds.length > 100) throw new Error("At most 100 reseed tasks can be deleted per confirmed operation");
    const tasks = await readReseedTasks();
    const existing = new Set(tasks.map((item) => item.id));
    const missing = taskIds.filter((taskId) => !existing.has(taskId));
    if (missing.length) return { status: "not_found", taskIds: missing };
    const input = { taskIds };
    const expectedRevisions = await getReseedTaskRevisions(tasks.filter((task) => taskIds.includes(task.id)));
    return guarded("ptpp.reseed.delete", input, request, taskIds.length === 1 ? "删除辅种任务" : `删除 ${taskIds.length} 个辅种任务`, [{ path: "taskIds", before: taskIds, after: "删除" }], async () => {
      return await sendMessage("executePtpCommand", { command: "reseed.delete", input: { ...input, expectedRevisions }, source: "mcp" });
    }, JSON.stringify(expectedRevisions));
  });
  handlers.set("ptpp.reseed.clear", async (_raw, request) => {
    const expectedRevisions = await getReseedTaskRevisions(await readReseedTasks());
    if (!expectedRevisions.length) return { status: "no_change", totalCount: 0 };
    return guarded("ptpp.reseed.clear", {}, request, "清空辅种任务", [{ path: "tasks", before: expectedRevisions.length, after: 0 }], async () => {
      return await sendMessage("executePtpCommand", { command: "reseed.clear", input: { expectedRevisions }, source: "mcp" });
    }, JSON.stringify(expectedRevisions));
  });
  handlers.set("ptpp.reseed.update", async (raw, request) => {
    const value = record(raw); const taskId = stringValue(value, "taskId");
    const task = (await readReseedTasks()).find((item) => item.id === taskId);
    if (!task) return { status: "not_found", taskId };
    // Confirmation stores the canonical form `{ taskId, patch }`. Accept that
    // form on replay as well as the public flat input, so approval execution
    // does not silently drop the requested fields.
    const patchInput = value.patch && typeof value.patch === "object" && !Array.isArray(value.patch)
      ? value.patch as JsonObject
      : value;
    const next = structuredClone(task.downloadOptions);
    const patch: JsonObject = {};
    if (typeof patchInput.downloaderId === "string" && patchInput.downloaderId.trim()) { next.downloaderId = patchInput.downloaderId.trim().slice(0, 240) as typeof next.downloaderId; patch.downloaderId = next.downloaderId; }
    if (typeof patchInput.savePath === "string") { next.savePath = patchInput.savePath.slice(0, 500); patch.savePath = next.savePath; }
    if (typeof patchInput.label === "string" || typeof patchInput.autoStart === "boolean") {
      const addOptions = next.addTorrentOptions ?? {};
      if (typeof patchInput.label === "string") { addOptions.label = patchInput.label.slice(0, 200); patch.label = addOptions.label; }
      if (typeof patchInput.autoStart === "boolean") { addOptions.addAtPaused = !patchInput.autoStart; patch.autoStart = patchInput.autoStart; }
      next.addTorrentOptions = addOptions;
    }
    if (!Object.keys(patch).length) throw new Error("at least one reseed option is required");
    const input = { taskId, patch };
    const expectedTaskRevision = await getReseedTaskRevision(task);
    return guarded("ptpp.reseed.update", input, request, "修改辅种任务下载设置", [{ path: "downloadTarget", before: summarizeReseedTarget(task.downloadOptions), after: summarizeReseedTarget(next) }], async () => {
      return await sendMessage("executePtpCommand", { command: "reseed.update", input: { taskId, ...patch, expectedTaskRevision }, source: "mcp" });
    }, expectedTaskRevision);
  });
  handlers.set("ptpp.reseed.set_base", async (raw, request) => {
    const value = record(raw); const taskId = stringValue(value, "taskId"); const itemIndex = value.itemIndex;
    const task = (await readReseedTasks()).find((item) => item.id === taskId);
    const items = task?.items ?? [];
    if (!task || typeof itemIndex !== "number" || !Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= items.length) return { status: "not_found", taskId };
    if (itemIndex === 0) return { status: "no_change", taskId, itemIndex };
    const expectedTaskRevision = await getReseedTaskRevision(task);
    const target = reseedBaseTarget(await readReseedMetadata(), task, itemIndex);
    const expectedTargetRevision = await getReseedTargetRevision(target);
    const input = { taskId, itemIndex };
    return guarded("ptpp.reseed.set_base", input, request, "切换辅种任务基准种子", [
      { path: "baseItem", before: { index: 0, siteId: items[0].site }, after: { index: itemIndex, siteId: items[itemIndex].site } },
      { path: "downloadTarget", before: summarizeReseedTarget(task.downloadOptions), after: summarizeReseedTarget(target) },
    ], async () => {
      return await sendMessage("executePtpCommand", { command: "reseed.set_base", input: { ...input, expectedTaskRevision, expectedTargetRevision }, source: "mcp" });
    }, `${expectedTaskRevision}:${expectedTargetRevision}`);
  });
  handlers.set("ptpp.reseed.send", async (raw, request) => {
    const value = record(raw);
    const taskId = stringValue(value, "taskId");
    const mode = value.mode === "base" || value.mode === "others" || value.mode === "all" ? value.mode : undefined;
    if (!mode) throw new Error("mode must be base, others, or all");
    const task = (await readReseedTasks()).find((item) => item.id === taskId);
    if (!task) return { status: "not_found", taskId };
    const itemCount = Array.isArray(task.items) ? mode === "base" ? Math.min(1, task.items.length) : mode === "others" ? Math.max(0, task.items.length - 1) : task.items.length : 0;
    if (!itemCount) return { status: "no_change", taskId, mode, totalCount: 0 };
    const expectedTaskRevision = await getReseedTaskRevision(task);
    const input = { taskId, mode };
    return guarded("ptpp.reseed.send", input, request, "推送辅种任务种子", [{ path: "items", before: 0, after: itemCount }, { path: "mode", after: mode }, { path: "downloadTarget", after: summarizeReseedTarget(task.downloadOptions) }], async () => {
      return await sendMessage("executePtpCommand", { command: "reseed.send", input: { ...input, expectedTaskRevision }, source: "mcp" });
    }, expectedTaskRevision);
  });
  handlers.set("ptpp.reseed.copy_links", async (raw, request) => {
    const taskId = stringValue(raw, "taskId");
    const task = (await readReseedTasks()).find((item) => item.id === taskId);
    if (!task) return { status: "not_found", taskId };
    const items = task.items;
    const urls = items.filter((item) => typeof item.url === "string" && item.url.trim());
    if (!urls.length) return { status: "no_change", taskId, totalCount: 0 };
    const expectedItemsSignature = getReseedItemsSignature(items);
    const expectedTaskRevision = await getReseedTaskRevision(task);
    const input = { taskId };
    return guarded("ptpp.reseed.copy_links", input, request, `复制 ${urls.length} 个辅种链接到本机剪贴板`, [{ path: "links", before: "保留在本机", after: `${urls.length} 个链接复制到剪贴板` }], async () => {
      const result = await sendMessage("executePtpCommand", { command: "reseed.copy_links", input: { ...input, expectedItemsSignature, expectedTaskRevision }, source: "mcp" }) as { status?: string; copiedCount?: number } | undefined;
      if (result?.status !== "executed") return { status: result?.status ?? "failed", copiedCount: 0 };
      return { status: "executed", copiedCount: result.copiedCount ?? urls.length };
    }, expectedTaskRevision);
  });
  for (const action of ["pause", "resume", "delete"] as const) {
    const capability = `ptpp.downloaders.${action}` as TMcpCapabilityName;
    handlers.set(capability, async (raw, request) => {
      const input = downloaderTorrentInput(raw, action === "delete");
      const missing = await missingDownloaderTorrentIds(sendMessage, input.downloaderId, input.torrentIds);
      if (missing.length) {
        return {
          status: missing.length === input.torrentIds.length ? "not_found" : "partial",
          downloaderId: input.downloaderId,
          requestedCount: input.torrentIds.length,
          foundCount: input.torrentIds.length - missing.length,
          missingTorrentIds: missing,
          skipped: input.torrentIds.length - missing.length,
        };
      }

      const operationInput = {
        downloaderId: input.downloaderId,
        torrentIds: input.torrentIds,
        ...(action === "delete" ? { removeData: input.removeData } : {}),
      };
      const summary = action === "pause"
        ? `暂停 ${input.torrentIds.length} 个下载器任务`
        : action === "resume"
          ? `继续 ${input.torrentIds.length} 个下载器任务`
          : input.removeData ? `删除 ${input.torrentIds.length} 个下载器任务及文件` : `删除 ${input.torrentIds.length} 个下载器任务`;
      const diff = [
        { path: "downloaderId", before: input.downloaderId, after: input.downloaderId },
        { path: "torrentIds", before: input.torrentIds, after: action === "pause" ? "暂停" : action === "resume" ? "继续" : input.removeData ? "删除任务和文件" : "删除任务" },
      ];
      return guarded(capability, operationInput, request, summary, diff, async () => {
        // The confirmation is bound to the complete target set. If a task
        // disappeared while the prompt was open, fail closed instead of
        // partially applying the approved request to a different set.
        const changed = await missingDownloaderTorrentIds(sendMessage, input.downloaderId, input.torrentIds);
        if (changed.length) return { status: "conflict", downloaderId: input.downloaderId, missingTorrentIds: changed };

        return await sendMessage("executePtpCommand", {
          command: `downloaders.${action}` as "downloaders.pause" | "downloaders.resume" | "downloaders.delete",
          input: {
            downloaderId: input.downloaderId,
            torrentIds: input.torrentIds,
            ...(action === "delete" ? { removeData: input.removeData } : {}),
          },
          source: "mcp",
        });
      });
    });
  }
  handlers.set("ptpp.backups.run", async (raw, request) => { const backupServerId = stringValue(raw, "backupServerId"); const metadata = await sendMessage("getExtStorage", "metadata") as JsonObject; const servers = metadata?.backupServers && typeof metadata.backupServers === "object" ? metadata.backupServers as JsonObject : {}; if (!Object.hasOwn(servers, backupServerId)) return { status: "not_found", backupServerId }; return guarded("ptpp.backups.run", { backupServerId }, request, "启动手动备份", [{ path: "backupServerId", before: backupServerId, after: "执行手动备份" }], async () => { const result = await sendMessage("runBackup", { backupServerId, trigger: "manual" }); return { backupServerId, queued: result === true }; }); });
  handlers.set("ptpp.backups.cancel_retry", async (raw, request) => { const backupServerId = stringValue(raw, "backupServerId"); const input = { backupServerId }; return guarded("ptpp.backups.cancel_retry", input, request, "取消备份重试", [{ path: "backupServerId", before: backupServerId, after: "取消待重试" }], async () => { const result = await sendMessage("cancelBackupRetry", backupServerId); return { backupServerId, cancelled: result === true }; }); });
  handlers.set("ptpp.backups.delete", async (raw, request) => {
    const value = record(raw);
    const backupServerId = stringValue(value, "backupServerId");
    const requestedKeys = Array.isArray(value.fileKeys)
      ? value.fileKeys.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().slice(0, 240))
      : value.fileKey !== undefined ? [stringValue(value, "fileKey")] : [];
    const fileKeys = [...new Set(requestedKeys)];
    if (!fileKeys.length || fileKeys.length > 100) throw new Error("fileKey or fileKeys must contain 1-100 items");
    const files = await sendMessage("getBackupHistory", backupServerId) as unknown[];
    const paths: Array<{ fileKey: string; path: string }> = [];
    for (const fileKey of fileKeys) {
      const index = files.findIndex((file, fileIndex) => projectBackupFile(file, fileIndex).fileKey === fileKey);
      const file = index >= 0 && files[index] && typeof files[index] === "object" ? files[index] as JsonObject : undefined;
      if (typeof file?.path !== "string") return { status: "not_found", backupServerId, fileKey };
      paths.push({ fileKey, path: file.path });
    }
    const input = { backupServerId, fileKeys };
    return guarded("ptpp.backups.delete", input, request, `删除 ${fileKeys.length} 个远程备份文件`, [{ path: "fileKeys", before: fileKeys, after: "删除" }], async () => {
      const results: Array<{ fileKey: string; status: string }> = [];
      for (const item of paths) {
        try {
          const result = await sendMessage("executePtpCommand", { command: "backups.delete", input: { backupServerId, path: item.path }, source: "mcp" });
          results.push({ fileKey: item.fileKey, status: result?.status === "executed" ? "deleted" : "failed" });
        } catch { results.push({ fileKey: item.fileKey, status: "failed" }); }
      }
      const deletedCount = results.filter((item) => item.status === "deleted").length;
      return { status: deletedCount === results.length ? "executed" : deletedCount ? "partial_failure" : "failed", backupServerId, requestedCount: results.length, deletedCount, failedCount: results.length - deletedCount, results };
    });
  });
  handlers.set("ptpp.backups.cleanup", async (raw, request) => {
    const value = record(raw);
    const backupServerId = stringValue(value, "backupServerId");
    const previewToken = stringValue(value, "previewToken");
    const fileKeys = Array.isArray(value.fileKeys) ? [...new Set(value.fileKeys.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().slice(0, 240)))] : [];
    if (!fileKeys.length || fileKeys.length > 100) throw new Error("fileKeys must contain 1-100 items");
    const files = await sendMessage("getBackupHistory", backupServerId) as unknown[];
    const paths: string[] = [];
    for (const fileKey of fileKeys) {
      const index = files.findIndex((file, fileIndex) => projectBackupFile(file, fileIndex).fileKey === fileKey);
      const file = index >= 0 && files[index] && typeof files[index] === "object" ? files[index] as JsonObject : undefined;
      if (typeof file?.path !== "string") return { status: "conflict", fileKey };
      paths.push(file.path);
    }
    const input = { backupServerId, previewToken, fileKeys, includeLegacyOnce: value.includeLegacyOnce === true };
    return guarded("ptpp.backups.cleanup", input, request, "执行备份清理", [{ path: "fileKeys", before: fileKeys, after: "删除选定备份" }], async () => {
      return await sendMessage("executePtpCommand", { command: "backups.cleanup", input: { backupServerId, previewToken, paths, includeLegacyOnce: value.includeLegacyOnce === true }, source: "mcp" });
    });
  });
  handlers.set("ptpp.backups.cleanup_resume", async (raw, request) => {
    const backupServerId = stringValue(raw, "backupServerId");
    const runId = stringValue(raw, "runId");
    return guarded("ptpp.backups.cleanup_resume", { backupServerId, runId }, request, "继续备份清理", [{ path: "runId", before: runId, after: "继续执行" }], async () => await sendMessage("executePtpCommand", { command: "backups.cleanup_resume", input: { backupServerId, runId }, source: "mcp" }));
  });

  return { descriptors, handlers };
}
