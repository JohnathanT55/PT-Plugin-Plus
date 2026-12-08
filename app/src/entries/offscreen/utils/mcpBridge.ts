import { onMessage, sendMessage } from "@/messages.ts";
import { BackupFields, type IConfigPiniaStorageSchema, type IKeepUploadTask, type IMetadataPiniaStorageSchema, type ISearchData, type IDownloadTorrentOption, type IQueueDownloadBatchRequest, type IRestoreOptions, type TBackupFields } from "@/shared/types.ts";
import type { IBackupData } from "@ptd/backupServer";
import { entityList, getBackupServer, getBackupServerMetaData } from "@ptd/backupServer";
import type { ITorrent } from "@ptd/site";
import { getReseedTaskRevision, getReseedTaskRevisions, getReseedTargetRevision, reseedBaseTarget } from "@/shared/reseedRevision.ts";
import {
  sanitizeAiContext,
  sanitizeAiHistory,
  type IAiAssistRequest,
  type IAiAssistResponse,
} from "@/shared/aiAssistant.ts";
import type {
  IMcpBridgeConfig,
  IMcpCapabilityDescriptor,
  IMcpBridgeHandshakeRequest,
  IMcpBridgeHandshakeResponse,
  IMcpBridgeStatus,
  IMcpPageContextRequest,
  IMcpPageContextRegistration,
  IMcpSessionOpenRequest,
  IMcpSessionOpenResponse,
  IMcpSessionPollResponse,
  IMcpCommandRequest,
  TMcpCommandName,
  TMcpCapabilityName,
  TMcpPageName,
} from "@/shared/mcpBridge.ts";
import { pageContextKey, sanitizeMcpPageState, type IMcpPageState } from "@/shared/mcpPageState.ts";
import { executeBoundedCapability, McpSessionManager } from "./mcpSession.ts";
import { createMcpBusinessCapabilities } from "./mcpBusinessCapabilities.ts";
import type { IMcpUserDataRefreshProgress } from "@/shared/mcpUserDataRefreshProgress.ts";
import { createMcpSearchCapabilities } from "./mcpSearchCapabilities.ts";
import { createMcpSearchViewRegistry } from "./mcpSearchViewRegistry.ts";
import { MCP_SEARCH_VIEW_PORT } from "@/shared/mcpSearchView.ts";
import { createMcpSettingsCapabilities } from "./mcpSettingsCapabilities.ts";
import { createMcpReadCapabilities } from "./mcpReadCapabilities.ts";
import { createMcpActionCapabilities } from "./mcpActionCapabilities.ts";
import { createMcpWriteCapabilities } from "./mcpWriteCapabilities.ts";
import { createMcpDownloaderCapabilities } from "./mcpDownloaderCapabilities.ts";
import { createMcpSiteCapabilities } from "./mcpSiteCapabilities.ts";
import { createMcpSearchSolutionCapabilities } from "./mcpSearchSolutionCapabilities.ts";
import { createMcpUserDataHistoryCapabilities } from "./mcpUserDataHistoryCapabilities.ts";
import { createMcpBackupCapabilities } from "./mcpBackupCapabilities.ts";
import { executeStoredMcpConfirmation, McpConfirmationStore } from "./mcpConfirmation.ts";
import { classifyMcpOperationOutcome, createMcpOperationExport, McpOperationService, parseMcpOperationStatus, redactOperationDiff, type IMcpOperationRecord } from "./mcpOperationService.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";
import { createMcpFileCapabilities } from "./mcpFileCapabilities.ts";
import { createMcpContentCapabilities } from "./mcpContentCapabilities.ts";
import { createMcpUiCapabilities } from "./mcpUiCapabilities.ts";
import { executeBrowserCommand } from "@/shared/mcpBrowserCommands.ts";
import { mcpOperationLabel } from "@/shared/mcpOperationPresentation.ts";
import { runtimeBrowserName, safeBridgeErrorMessage } from "@/shared/runtimeBrowser.ts";
import { executeConfigurationCommand } from "./mcpConfigurationService.ts";
import { createMcpBackupCommandService } from "./mcpBackupService.ts";
import { restoreBackupData } from "./backup.ts";
import { copyTextToClipboard } from "./clipboardText.ts";
import { getReseedItemsSignature } from "@/shared/mcpBridge.ts";

const PROTOCOL_VERSION = 1 as const;

// Offscreen documents expose only a subset of the Chrome runtime API in some
// MV3 builds (notably `getManifest` may be absent).  The build already embeds
// the exact extension version used by the manifest, so use that stable value
// for bridge identification instead of probing the runtime API.
const EXTENSION_VERSION = __EXT_VERSION__.replace(/^v/, "");

const PAGE_CONTEXT_FIELDS = ["searchKey", "torrentTitles", "torrentResults", "siteSummary", "failures"] as const;
type TPageContext = NonNullable<IAiAssistRequest["context"]>;
type TPageName = TMcpPageName;
const PAGE_NAMES = [
  "search", "my-data", "snapshot", "download-history", "collection", "reseed", "downloaders",
  "settings-downloader", "settings-base", "settings-site", "settings-download-paths", "settings-search-solution", "settings-backup",
  "about", "timeline", "statistic", "link-push",
] as const;

// Only standalone pages belong here: link-push requires a local link payload
// and closes its tab when opened without one. Use browser.push_link instead.
const ROUTE_CATALOG = [
  { id: "my-data", path: "/my-data", title: "我的数据" },
  { id: "downloaders", path: "/my-client", title: "我的下载器" },
  { id: "search", path: "/search-entity", title: "搜索结果" },
  { id: "snapshot", path: "/search-result-snapshot", title: "搜索快照" },
  { id: "download-history", path: "/download-history", title: "下载历史" },
  { id: "collection", path: "/my-collection", title: "收藏列表" },
  { id: "reseed", path: "/keep-upload-task", title: "辅种任务" },
  { id: "settings-downloader", path: "/set-downloader", title: "下载服务器" },
  { id: "settings-base", path: "/set-base", title: "常规设置" },
  { id: "settings-site", path: "/set-site", title: "站点设置" },
  { id: "settings-download-paths", path: "/set-download-paths", title: "下载目录" },
  { id: "settings-search-solution", path: "/set-search-solution", title: "搜索方案" },
  { id: "settings-backup", path: "/set-backup", title: "备份与恢复" },
  { id: "about", path: "/technology-stack", title: "关于" },
  { id: "timeline", path: "/user-data-timeline", title: "数据时间线" },
  { id: "statistic", path: "/user-data-statistic", title: "数据统计" },
] as const;

interface StoredPageContext {
  page: TPageName;
  instanceId: string;
  context?: TPageContext;
  state?: IMcpPageState;
  updatedAt: number;
}

const pageContexts = new Map<string, StoredPageContext>();
const PAGE_CONTEXT_TTL_MS = 30 * 60_000;
const MAX_PAGE_CONTEXTS = 32;

function prunePageContexts(now = Date.now()): void {
  for (const [key, item] of pageContexts) if (item.updatedAt + PAGE_CONTEXT_TTL_MS <= now) pageContexts.delete(key);
  if (pageContexts.size <= MAX_PAGE_CONTEXTS) return;
  const oldest = [...pageContexts.entries()].sort((left, right) => left[1].updatedAt - right[1].updatedAt);
  for (const [key] of oldest.slice(0, pageContexts.size - MAX_PAGE_CONTEXTS)) pageContexts.delete(key);
}

const capabilityDescriptors: IMcpCapabilityDescriptor[] = [
  {
    id: "ptpp.extension_info",
    version: 1,
    kind: "query",
    sensitivity: "public",
    description: "读取 PTPP 扩展版本、浏览器和当前已注册 capability 列表。",
    confirmation: "none",
    outputSchema: { type: "object" },
    maxResultBytes: 8_192,
  },
  {
    id: "ptpp.page_context",
    version: 1,
    kind: "query",
    sensitivity: "account",
    description: "读取用户当前已主动展示页面的脱敏上下文和受限页面状态；不开放 DOM 或原始 storage。",
    confirmation: "none",
    inputSchema: {
      type: "object",
      properties: {
        page: { enum: PAGE_NAMES },
        instanceId: { type: "string", maxLength: 160 },
        include: { type: "array", items: { enum: PAGE_CONTEXT_FIELDS } },
        maxItems: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
    outputSchema: { type: "object" },
    maxResultBytes: 32_768,
  },
  {
    id: "ptpp.ui.routes",
    version: 1,
    kind: "query",
    sensitivity: "public",
    description: "读取 PTPP 可打开的内部页面目录；只返回固定路由标识和产品标题。",
    confirmation: "none",
    outputSchema: { type: "object" },
    maxResultBytes: 16_384,
  },
  {
    id: "ptpp.ui.open",
    version: 1,
    kind: "action",
    sensitivity: "private",
    description: "打开一个固定的 PTPP 内部页面，不接受外部 URL 或脚本。",
    confirmation: "none",
    inputSchema: {
      type: "object",
      properties: { route: { type: "string", enum: ROUTE_CATALOG.map((item) => item.id) } },
      required: ["route"],
      additionalProperties: false,
    },
    outputSchema: { type: "object" },
    maxResultBytes: 8_192,
  },
];
let refreshProgressWrite: Promise<void> = Promise.resolve();
function publishUserDataRefreshProgress(progress?: IMcpUserDataRefreshProgress) {
  refreshProgressWrite = refreshProgressWrite
    .then(async () => { await sendMessage("setMcpUserDataRefreshProgress", progress ?? null); })
    .catch(() => undefined);
}
// A new offscreen instance has no active batch. Drop stale indicators.
publishUserDataRefreshProgress();
const mcpBusiness = createMcpBusinessCapabilities(
  (type, data) => sendMessage(type as any, data as any),
  publishUserDataRefreshProgress,
);
const confirmationStore = new McpConfirmationStore();
const mcpFiles = createMcpFileCapabilities((type, data) => sendMessage(type as any, data as any), confirmationStore);
const mcpContent = createMcpContentCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpUi = createMcpUiCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore, extensionVersion: EXTENSION_VERSION });
const backupCommandService = createMcpBackupCommandService((type, data) => sendMessage(type as any, data as any), {
  getMetadata: (type) => getBackupServerMetaData(type), serverTypes: entityList,
  testServer: async (server) => await (await getBackupServer(server)).ping(),
});
onMessage("stageMcpLocalReference", async ({ data }) => mcpLocalReferences.put(data.kind, data.value, { targetId: data.targetId }));
onMessage("releaseMcpLocalReference", async ({ data }) => mcpLocalReferences.remove(data));
const searchView = createMcpSearchViewRegistry();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== MCP_SEARCH_VIEW_PORT) return;
  const from = port.sender?.url?.split(/[?#]/, 1)[0];
  if (port.sender?.id !== chrome.runtime.id || from !== chrome.runtime.getURL("src/entries/options/index.html")) return;
  searchView.attach(port);
});
const mcpSearch = createMcpSearchCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore, view: searchView });
const mcpSettings = createMcpSettingsCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpRead = createMcpReadCapabilities((type, data) => sendMessage(type as any, data as any));
const mcpActions = createMcpActionCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpWrites = createMcpWriteCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpDownloaders = createMcpDownloaderCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpSites = createMcpSiteCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpSearchSolutions = createMcpSearchSolutionCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpUserHistory = createMcpUserDataHistoryCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpBackups = createMcpBackupCapabilities((type, data) => sendMessage(type as any, data as any), {
  confirmationStore,
  references: mcpLocalReferences,
  getMetadata: (type) => getBackupServerMetaData(type),
  serverTypes: entityList,
  testServer: async (server) => await (await getBackupServer(server)).ping(),
  restoreBackup: restoreBackupData,
});
const replacedCapabilities = new Set(["ptpp.search.start", "ptpp.search.status", "ptpp.search.results"]);
capabilityDescriptors.push(...mcpBusiness.descriptors.filter((descriptor) => !replacedCapabilities.has(descriptor.id)));
capabilityDescriptors.push(...mcpSearch.descriptors, ...mcpSettings.descriptors);
capabilityDescriptors.push(...mcpRead.descriptors);
capabilityDescriptors.push(...mcpActions.descriptors);
capabilityDescriptors.push(...mcpWrites.descriptors);
capabilityDescriptors.push(...mcpDownloaders.descriptors);
capabilityDescriptors.push(...mcpSites.descriptors);
capabilityDescriptors.push(...mcpSearchSolutions.descriptors);
capabilityDescriptors.push(...mcpUserHistory.descriptors);
capabilityDescriptors.push(...mcpBackups.descriptors);
capabilityDescriptors.push(...mcpFiles.descriptors);
capabilityDescriptors.push(...mcpContent.descriptors);
capabilityDescriptors.push(...mcpUi.descriptors);

const capabilityHandlers = new Map<TMcpCapabilityName, (input: unknown, request?: import("@/shared/mcpBridge.ts").IMcpToolRequest) => Promise<unknown>>();
mcpBusiness.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpSearch.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpSettings.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpRead.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpActions.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpWrites.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpDownloaders.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpSites.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpSearchSolutions.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpUserHistory.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpBackups.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpFiles.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpContent.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
mcpUi.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));

capabilityDescriptors.push(
  {
    id: "ptpp.operations.list",
    version: 1,
    kind: "query",
    sensitivity: "private",
    description: "分页读取 MCP 写操作的安全结果摘要，不返回原始参数、凭据或完整业务响应。",
    confirmation: "none",
    inputSchema: { type: "object", properties: { scope: { type: "string", maxLength: 200 }, status: { enum: ["pending", "running", "done", "failed", "unknown"] }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false },
    outputSchema: { type: "object" },
    maxResultBytes: 65_536,
  },
  {
    id: "ptpp.operations.get",
    version: 1,
    kind: "query",
    sensitivity: "private",
    description: "读取一个 MCP 写操作的安全状态与结果摘要。",
    confirmation: "none",
    inputSchema: { type: "object", properties: { operationId: { type: "string", minLength: 1, maxLength: 200 }, scope: { type: "string", maxLength: 200 } }, required: ["operationId"], additionalProperties: false },
    outputSchema: { type: "object" },
    maxResultBytes: 32_768,
  },
  {
    id: "ptpp.operations.pending",
    version: 1,
    kind: "query",
    sensitivity: "private",
    description: "读取尚未完成的确认提案安全摘要，便于恢复确认闭环；不返回原始参数、凭据或下载链接。",
    confirmation: "none",
    inputSchema: { type: "object", properties: { scope: { type: "string", maxLength: 200 }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false },
    outputSchema: { type: "object" },
    maxResultBytes: 32_768,
  },
  {
    id: "ptpp.operations.cancel",
    version: 1,
    kind: "action",
    sensitivity: "private",
    description: "取消一个尚未执行的确认提案；取消不会触发业务副作用。",
    confirmation: "none",
    inputSchema: { type: "object", properties: { confirmationId: { type: "string", minLength: 1, maxLength: 200 } }, required: ["confirmationId"], additionalProperties: false },
    outputSchema: { type: "object" },
    maxResultBytes: 8_192,
  },
  {
    id: "ptpp.operations.export",
    version: 1,
    kind: "query",
    sensitivity: "private",
    description: "生成不含原始参数、确认 ID、作用域或摘要文本的操作审计导出引用；需另行使用 files.export 确认保存到本机。",
    confirmation: "none",
    inputSchema: { type: "object", properties: { scope: { type: "string", maxLength: 200 }, status: { enum: ["pending", "running", "done", "failed", "unknown"] }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false },
    outputSchema: { type: "object" },
    maxResultBytes: 8_192,
  },
);


function parsePageContextInput(input: unknown): IMcpPageContextRequest {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const page = (PAGE_NAMES as readonly string[]).includes(String(value.page)) ? value.page as TPageName : undefined;
  const instanceId = typeof value.instanceId === "string" && value.instanceId.trim() ? value.instanceId.trim().slice(0, 160) : undefined;
  const include = Array.isArray(value.include)
    ? value.include.filter(
        (item): item is (typeof PAGE_CONTEXT_FIELDS)[number] =>
          typeof item === "string" && (PAGE_CONTEXT_FIELDS as readonly string[]).includes(item),
      )
    : undefined;
  const parsedMaxItems = Number(value.maxItems);
  const maxItems = Number.isFinite(parsedMaxItems) ? Math.min(50, Math.max(1, Math.round(parsedMaxItems))) : 30;
  return { page, instanceId, include: include?.length ? [...new Set(include)] : undefined, maxItems };
}

function latestPageContext(page: TPageName): StoredPageContext | undefined {
  prunePageContexts();
  return [...pageContexts.values()].filter((item) => item.page === page).sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

function limitPageContext(
  context: TPageContext | undefined,
  request: IMcpPageContextRequest,
): TPageContext | undefined {
  if (!context) return undefined;
  const include = new Set(request.include ?? PAGE_CONTEXT_FIELDS);
  const maxItems = request.maxItems ?? 30;
  const bounded = sanitizeAiContext(context);
  if (!bounded) return undefined;
  const result: TPageContext = {
    ...(bounded.page ? { page: bounded.page } : {}),
    ...(bounded.pageInstanceId ? { pageInstanceId: bounded.pageInstanceId } : {}),
    ...(bounded.selection ? { selection: bounded.selection } : {}),
  };
  if (include.has("searchKey") && bounded.searchKey) result.searchKey = bounded.searchKey;
  if (include.has("torrentTitles") && bounded.torrentTitles)
    result.torrentTitles = bounded.torrentTitles.slice(0, maxItems);
  if (include.has("torrentResults") && bounded.torrentResults)
    result.torrentResults = bounded.torrentResults.slice(0, maxItems);
  if (include.has("siteSummary") && bounded.siteSummary) result.siteSummary = bounded.siteSummary.slice(0, maxItems);
  if (include.has("failures") && bounded.failures) result.failures = bounded.failures.slice(0, maxItems);
  return Object.keys(result).length ? result : undefined;
}

function registerCapability(id: TMcpCapabilityName, handler: (input: unknown) => Promise<unknown>) {
  capabilityHandlers.set(id, handler);
}

registerCapability("ptpp.extension_info", async () => ({
  extensionId: chrome.runtime.id,
  extensionVersion: EXTENSION_VERSION,
  browser: runtimeBrowserName(),
  capabilities: capabilityDescriptors.map((item) => item.id),
}));
registerCapability("ptpp.page_context", async (input) => {
  prunePageContexts();
  const request = parsePageContextInput(input);
  const page = request.page ?? "search";
  const stored = request.instanceId ? pageContexts.get(pageContextKey(page, request.instanceId)) : latestPageContext(page);
  const search = page === "search" ? searchView.resolve({ instanceId: request.instanceId ?? stored?.instanceId }) : undefined;
  const target = search?.status === "found" ? search.target : undefined;
  return {
    page,
    instanceId: target?.instanceId ?? stored?.instanceId,
    available: Boolean(target || stored),
    state: target?.state ?? stored?.state,
    context: limitPageContext(stored?.context, request),
  };
});
registerCapability("ptpp.ui.routes", async () => ({ routes: ROUTE_CATALOG.map((item) => ({ ...item })), count: ROUTE_CATALOG.length }));
registerCapability("ptpp.ui.open", async (input) => {
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const route = typeof value.route === "string" ? value.route : "";
  const target = ROUTE_CATALOG.find((item) => item.id === route);
  if (!target) throw safeError("route is not a supported PTPP page");
  await sendMessage("openOptionsPage", { path: target.path, reuseExisting: true });
  return { status: "opened", route: target.id };
});
registerCapability("ptpp.operations.list", async (input) => {
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const status = parseMcpOperationStatus(value.status);
  const page = await operationService.list({ scope: typeof value.scope === "string" ? value.scope.trim().slice(0, 200) : undefined, status, offset: Number(value.offset), limit: Number(value.limit) });
  return { ...page, items: page.items.map(publicOperation) };
});
registerCapability("ptpp.operations.get", async (input) => {
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const operationId = typeof value.operationId === "string" ? value.operationId.trim().slice(0, 200) : "";
  if (!operationId) throw safeError("operationId is required");
  const operation = await operationService.get(operationId, typeof value.scope === "string" ? value.scope.trim().slice(0, 200) : undefined);
  return { operation: operation ? publicOperation(operation) : undefined };
});
registerCapability("ptpp.operations.pending", async (input) => {
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const scope = typeof value.scope === "string" ? value.scope.trim().slice(0, 200) : undefined;
  const operations = await operationService.list({ status: "pending", scope, offset: Number(value.offset), limit: Number(value.limit) });
  const confirmations = confirmationStore.list(scope ?? "")
    .filter((item) => operations.items.some((operation) => operation.confirmationId === item.confirmationId))
    .map((item) => ({ confirmationId: item.confirmationId, capability: item.capability, summary: item.summary, diff: redactOperationDiff(item.diff), expiresAt: item.expiresAt }));
  return { ...operations, items: operations.items.map(publicOperation), confirmations };
});
registerCapability("ptpp.operations.cancel", async (input) => {
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const confirmationId = typeof value.confirmationId === "string" ? value.confirmationId.trim().slice(0, 200) : "";
  if (!confirmationId) throw safeError("confirmationId is required");
  const revoked = confirmationStore.revoke(confirmationId);
  const decided = await operationService.decide(confirmationId, "cancelled");
  return { status: revoked || decided ? "cancelled" : "not_found", confirmationId };
});

function safeError(message: string): Error {
  return new Error(message);
}

function publicOperation(record: IMcpOperationRecord) {
  const { operationId, capability, source, summary, createdAt, updatedAt, status, result, error } = record;
  return { operationId, capability, source, summary: mcpOperationLabel(capability, summary), createdAt, updatedAt, status, result, error };
}

function normalizeBridgeUrl(input: string): string {
  const value = input.trim();
  if (!value) throw safeError("请先配置 MCP bridge 地址");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw safeError("MCP bridge 地址不是有效的 URL");
  }
  if (!(url.protocol === "http:" || url.protocol === "https:")) {
    throw safeError("MCP bridge 只允许 HTTP 或 HTTPS");
  }
  if (
    url.username ||
    url.password ||
    [...url.searchParams.keys()].some((key) => /token|secret|password|key/i.test(key))
  ) {
    throw safeError("MCP bridge 地址不能内嵌凭据");
  }
  return url.toString().replace(/\/$/, "");
}

function timeoutMs(value: unknown): number {
  const normalized = Number(value);
  return Number.isFinite(normalized) ? Math.min(60_000, Math.max(1_000, Math.round(normalized))) : 30_000;
}

function defaultStatus(config: IConfigPiniaStorageSchema): IMcpBridgeStatus {
  return {
    enabled: config.mcp?.enabled === true,
    connected: false,
    status: config.mcp?.enabled === true ? "error" : "disabled",
    capabilities: [],
  };
}

let instanceIdPromise: Promise<string | undefined> | undefined;

/** Stable random id of this profile's install; never derived from user data. */
async function getInstanceId(): Promise<string | undefined> {
  instanceIdPromise ??= (async () => {
    try {
      const stored = await sendMessage("getExtStorage", "mcpInstanceId");
      if (typeof stored === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(stored)) return stored;
      const created = crypto.randomUUID().replace(/-/g, "");
      await sendMessage("setExtStorage", { key: "mcpInstanceId", value: created });
      return created;
    } catch {
      instanceIdPromise = undefined;
      return undefined;
    }
  })();
  return instanceIdPromise;
}

async function getConfig(): Promise<IConfigPiniaStorageSchema> {
  return (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema;
}

const operationService = new McpOperationService({
  load: async () => await sendMessage("getExtStorage", "mcpOperations"),
  save: async (snapshot) => { await sendMessage("setExtStorage", { key: "mcpOperations", value: snapshot }); },
  retentionDays: 30,
  maxRecords: 2_000,
});

registerCapability("ptpp.operations.export", async (input) => {
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const status = parseMcpOperationStatus(value.status);
  const page = await operationService.list({
    scope: typeof value.scope === "string" ? value.scope.trim().slice(0, 200) : undefined,
    status,
    offset: Number(value.offset),
    limit: Number(value.limit),
  });
  const exported = createMcpOperationExport(page.items);
  const output = mcpLocalReferences.put("output", {
    text: JSON.stringify(exported),
    mimeType: "application/json",
    filename: "ptpp-operation-audit.json",
  });
  return { status: "preview", outputRef: output.ref, outputExpiresAt: output.expiresAt, total: page.total, offset: page.offset, limit: page.limit, itemCount: exported.items.length, localFileRequired: true };
});

const commandSummaries: Record<TMcpCommandName, string> = {
  "sites.open": "打开站点页面",
  "user_data.refresh": "刷新站点用户数据",
  "user_data.cancel_refresh": "取消用户数据刷新队列",
  "user_data.history_delete": "删除站点用户数据历史",
  "downloads.submit": "提交下载任务",
  "reseed.create": "创建辅种任务",
  "snapshots.create": "创建搜索快照",
  "snapshots.rename": "重命名搜索快照",
  "snapshots.delete": "删除搜索快照",
  "snapshots.clear": "清空搜索快照",
  "collections.remove": "删除收藏项目",
  "collections.toggle": "添加或取消收藏项目",
  "collections.update": "修改收藏项目",
  "collections.clear": "清空收藏项目",
  "collections.group_create": "创建收藏分组",
  "collections.group_update": "修改收藏分组",
  "collections.group_delete": "删除收藏分组",
  "collections.group_assign": "调整收藏分组成员",
  "collections.group_default": "设置默认收藏分组",
  "download_history.delete": "删除下载历史",
  "download_history.clear": "清空下载历史",
  "download_history.retry": "重新排队下载历史",
  "reseed.delete": "删除辅种任务",
  "reseed.clear": "清空辅种任务",
  "reseed.update": "修改辅种任务下载设置",
  "reseed.set_base": "切换辅种任务基准种子",
  "reseed.send": "推送辅种任务种子",
  "reseed.copy_links": "复制辅种任务链接",
  "downloaders.pause": "暂停下载器任务",
  "downloaders.resume": "继续下载器任务",
  "downloaders.delete": "删除下载器任务",
  "backups.run": "启动手动备份",
  "backups.cancel_retry": "取消备份重试",
  "backups.export": "导出备份文件",
  "backups.restore": "恢复备份数据",
  "backups.delete": "删除远程备份文件",
  "backups.cleanup": "执行备份清理",
  "backups.cleanup_resume": "继续备份清理",
  "movies.cache_clear": "清理影片资料缓存",
  "browser.open_options": "打开 PTPP 页面",
  "browser.search": "打开搜索结果页面",
  "downloader_configs.save": "保存下载器配置",
  "downloader_configs.delete": "删除下载器配置并清理绑定",
  "download_defaults.save_local": "保存默认下载目标",
  "site_configs.save": "保存站点配置",
  "site_configs.delete": "删除站点配置并清理关联",
  "site_download_profiles.save_local": "保存站点下载绑定",
  "site_download_profiles.delete_local": "删除站点下载绑定",
  "search_solutions.save": "保存搜索方案",
  "search_solutions.enabled": "调整搜索方案启用状态",
  "search_solutions.default": "设置默认搜索方案",
  "search_solutions.copy": "复制搜索方案",
  "search_solutions.delete": "删除搜索方案",
  "search_solutions.import": "导入搜索方案",
  "search_solutions.export": "导出搜索方案",
  "backup_servers.save": "保存备份服务器配置",
  "backup_servers.test": "测试备份服务器连接",
  "backup_servers.delete": "删除备份服务器配置",
};

function commandInput(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

function commandString(input: Record<string, unknown>, key: string, max = 500): string {
  const value = input[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value.trim().slice(0, max);
}

function commandStrings(input: Record<string, unknown>, key: string, maxItems = 100): string[] {
  const value = input[key];
  if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
  const result = [...new Set(value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().slice(0, 500)))];
  if (!result.length || result.length > maxItems) throw new Error(`${key} must contain 1-${maxItems} items`);
  return result;
}

function commandDownloadItems(input: Record<string, unknown>): IDownloadTorrentOption[] {
  const raw = input.items;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) throw new Error("items must contain 1-100 items");
  return raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`items[${index}] is invalid`);
    const value = item as Record<string, unknown>;
    if (!value.torrent || typeof value.torrent !== "object" || Array.isArray(value.torrent)) throw new Error(`items[${index}].torrent is invalid`);
    if (typeof value.downloaderId !== "string" || !value.downloaderId.trim()) throw new Error(`items[${index}].downloaderId is required`);
    const addTorrentOptions = value.addTorrentOptions && typeof value.addTorrentOptions === "object" && !Array.isArray(value.addTorrentOptions)
      ? value.addTorrentOptions
      : undefined;
    return {
      torrent: value.torrent as IDownloadTorrentOption["torrent"],
      downloaderId: value.downloaderId.trim(),
      ...(addTorrentOptions ? { addTorrentOptions: addTorrentOptions as IDownloadTorrentOption["addTorrentOptions"] } : {}),
      ...(typeof value.localDownloadMethod === "string" ? { localDownloadMethod: value.localDownloadMethod as IDownloadTorrentOption["localDownloadMethod"] } : {}),
    };
  });
}

async function executeLocalCommand(command: TMcpCommandName, input: unknown): Promise<unknown> {
  const value = commandInput(input);
  switch (command) {
    case "sites.open": {
      const requestedIds = Array.isArray(value.siteIds)
        ? [...new Set(value.siteIds.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().slice(0, 240)))]
        : [];
      if (requestedIds.length > 100) throw new Error("siteIds must contain at most 100 items");
      const sites = await sendMessage("getSiteList", undefined) as Array<{ id?: unknown; url?: unknown; offline?: unknown }>;
      const requested = requestedIds.length ? new Set(requestedIds) : undefined;
      const selected = sites.filter((site) => {
        if (site.offline === true) return false;
        if (requested && !requested.has(typeof site.id === "string" ? site.id : "")) return false;
        return true;
      });
      const urls = selected
        .map((site) => typeof site.url === "string" ? site.url.trim() : "")
        .filter((url) => /^https?:\/\//i.test(url));
      const openedCount = urls.length ? await sendMessage("openSiteTabs", urls) : 0;
      return { status: "executed", requestedCount: selected.length, openableCount: urls.length, openedCount };
    }
    case "user_data.refresh": {
      const siteId = commandString(value, "siteId", 240);
      const userInfo = await sendMessage("getSiteUserInfoResult", siteId);
      return { status: "executed", siteId, userInfo };
    }
    case "user_data.cancel_refresh":
      await sendMessage("cancelUserInfoQueue", undefined);
      return { status: "executed" };
    case "user_data.history_delete": {
      const siteId = commandString(value, "siteId", 240);
      const dates = commandStrings(value, "dates", 100);
      const now = new Date();
      const currentDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const deletableDates = dates.filter((date) => date !== currentDate);
      if (!deletableDates.length) return { status: "no_change", siteId, removedCount: 0 };
      await sendMessage("removeSiteUserInfo", { siteId, date: deletableDates });
      return { status: "executed", siteId, removedCount: deletableDates.length };
    }
    case "downloads.submit": {
      const items = commandDownloadItems(value);
      const intervalSeconds = value.intervalSeconds === undefined ? undefined : Number(value.intervalSeconds);
      if (intervalSeconds !== undefined && (!Number.isInteger(intervalSeconds) || intervalSeconds < 0 || intervalSeconds > 86_400)) throw new Error("intervalSeconds must be an integer from 0 to 86400");
      const config = await sendMessage("getExtStorage", "config") as IConfigPiniaStorageSchema | undefined;
      const interval = intervalSeconds ?? Math.max(0, Number(config?.download?.batchDownloadInterval ?? 0));
      if (value.background === true || config?.download?.enableBackgroundDownload === true) {
        const queued = await sendMessage("queueDownloadBatch", { items, intervalSeconds: interval } satisfies IQueueDownloadBatchRequest) as { batchId?: string; totalCount?: number } | undefined;
        if (!queued?.batchId) throw new Error("Download batch was not queued");
        return { status: "queued", batchId: queued.batchId, totalCount: queued.totalCount ?? items.length, pendingCount: items.length };
      }
      let successCount = 0; let pendingCount = 0; let failedCount = 0;
      for (const [index, item] of items.entries()) {
        if (index > 0 && interval > 0) await new Promise((resolve) => setTimeout(resolve, interval * 1_000));
        try {
          const result = await sendMessage("downloadTorrent", item) as { downloadStatus?: string } | undefined;
          if (result?.downloadStatus === "failed") failedCount += 1;
          else if (result?.downloadStatus === "pending") pendingCount += 1;
          else successCount += 1;
        } catch { failedCount += 1; }
      }
      return { status: failedCount ? "partial_failure" : "executed", totalCount: items.length, successCount, pendingCount, failedCount };
    }
    case "reseed.create": {
      const task = value.task as IKeepUploadTask | undefined;
      if (!task || typeof task.id !== "string" || !Array.isArray(task.items) || !task.items.length) throw new Error("task is required");
      if (typeof value.expectedTargetRevision === "string") {
        const metadata = await sendMessage("getExtStorage", "metadata") as IMetadataPiniaStorageSchema;
        const emptyTarget = { ...task, downloadOptions: { downloaderId: "" } as IKeepUploadTask["downloadOptions"] };
        const target = reseedBaseTarget(metadata, emptyTarget, 0);
        if (!target.downloaderId || value.expectedTargetRevision !== await getReseedTargetRevision(target)) return { status: "conflict" };
      }
      if (await sendMessage("getKeepUploadTaskById", task.id)) return { status: "conflict" };
      await sendMessage("createKeepUploadTask", task);
      return { status: "executed", taskId: task.id };
    }
    case "snapshots.create": {
      const snapshotId = commandString(value, "snapshotId", 200);
      const name = commandString(value, "name", 240);
      const data = value.data && typeof value.data === "object" && !Array.isArray(value.data)
        ? value.data as Partial<ISearchData>
        : undefined;
      if (!data || !Array.isArray(data.searchResult)) throw new Error("snapshot data is invalid");
      const snapshotData = { ...data };
      delete snapshotData.mcpSource;
      const metadata = await sendMessage("getExtStorage", "metadata") as IMetadataPiniaStorageSchema | undefined;
      if (!metadata) throw new Error("snapshot metadata is unavailable");
      if (Object.hasOwn(metadata.snapshots ?? {}, snapshotId)) throw new Error("Search snapshot already exists");
      const snapshot = { id: snapshotId, name, createdAt: Date.now(), recordCount: data.searchResult.length };
      await sendMessage("saveSearchResultSnapshotData", { snapshotId, data: snapshotData as ISearchData });
      try {
        metadata.snapshots ??= {};
        metadata.snapshots[snapshotId] = snapshot;
        await sendMessage("setExtStorage", { key: "metadata", value: metadata });
      } catch (error) {
        await sendMessage("removeSearchResultSnapshotData", snapshotId).catch(() => undefined);
        throw error;
      }
      return { status: "executed", snapshotId, name, createdAt: snapshot.createdAt, recordCount: snapshot.recordCount };
    }
    case "snapshots.rename":
      await sendMessage("renameSearchResultSnapshot", { snapshotId: commandString(value, "snapshotId", 200), name: commandString(value, "name", 240) });
      return { status: "executed" };
    case "snapshots.delete":
      await sendMessage("removeSearchResultSnapshot", commandString(value, "snapshotId", 200));
      return { status: "executed" };
    case "snapshots.clear":
      await sendMessage("clearSearchResultSnapshotData", undefined);
      return { status: "executed" };
    case "collections.remove":
      return await sendMessage("removePtppCollectionItems", { links: commandStrings(value, "links") });
    case "collections.toggle": {
      const torrent = value.torrent && typeof value.torrent === "object" && !Array.isArray(value.torrent)
        ? value.torrent as ITorrent
        : undefined;
      if (!torrent || typeof torrent.site !== "string" || typeof torrent.id !== "string" || typeof torrent.title !== "string") throw new Error("torrent is invalid");
      const detailUrl = typeof value.detailUrl === "string" ? value.detailUrl.trim().slice(0, 2_000) : undefined;
      const groupId = typeof value.groupId === "string" ? value.groupId.trim().slice(0, 200) : undefined;
      return await sendMessage("togglePtppCollection", { torrent, ...(detailUrl ? { detailUrl } : {}), ...(groupId ? { groupId } : {}) });
    }
    case "collections.update":
      return await sendMessage("updatePtppCollectionItem", {
        link: commandString(value, "link"),
        patch: value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? value.patch : {},
      });
    case "collections.clear":
      return await sendMessage("clearPtppCollection", undefined);
    case "collections.group_create":
      return await sendMessage("createPtppCollectionGroup", {
        name: commandString(value, "name", 120),
        ...(typeof value.color === "string" ? { color: value.color.slice(0, 32) } : {}),
        ...(typeof value.description === "string" ? { description: value.description.slice(0, 240) } : {}),
      });
    case "collections.group_update":
      return await sendMessage("updatePtppCollectionGroup", {
        groupId: commandString(value, "groupId", 200),
        patch: value.patch && typeof value.patch === "object" && !Array.isArray(value.patch) ? value.patch : {},
      });
    case "collections.group_delete":
      return await sendMessage("deletePtppCollectionGroup", { groupId: commandString(value, "groupId", 200) });
    case "collections.group_assign":
      return await sendMessage("setPtppCollectionItemGroup", {
        link: commandString(value, "link"),
        groupId: commandString(value, "groupId", 200),
        assigned: value.assigned === true,
      });
    case "collections.group_default":
      return await sendMessage("setPtppDefaultCollectionGroup", { groupId: typeof value.groupId === "string" ? value.groupId : undefined });
    case "download_history.delete":
      {
        const downloadId = Number(commandString(value, "downloadId", 240));
        if (!Number.isSafeInteger(downloadId) || downloadId < 0) throw new Error("downloadId must be a valid numeric id");
        await sendMessage("deleteDownloadHistoryById", downloadId);
      }
      return { status: "executed" };
    case "download_history.clear":
      await sendMessage("clearDownloadHistory", undefined);
      return { status: "executed" };
    case "download_history.retry": {
      const items = commandDownloadItems(value);
      const intervalSeconds = value.intervalSeconds === undefined ? undefined : Number(value.intervalSeconds);
      if (intervalSeconds !== undefined && (!Number.isInteger(intervalSeconds) || intervalSeconds < 0 || intervalSeconds > 86_400)) {
        throw new Error("intervalSeconds must be an integer from 0 to 86400");
      }
      const config = await sendMessage("getExtStorage", "config") as IConfigPiniaStorageSchema | undefined;
      const interval = intervalSeconds ?? Math.max(0, Number(config?.download?.batchDownloadInterval ?? 0));
      if (config?.download?.enableBackgroundDownload === true) {
        const queued = await sendMessage("queueDownloadBatch", { items, intervalSeconds: interval } satisfies IQueueDownloadBatchRequest) as { batchId?: string; totalCount?: number } | undefined;
        return { status: "queued", batchId: queued?.batchId, totalCount: queued?.totalCount ?? items.length, pendingCount: items.length };
      }
      let successCount = 0;
      let pendingCount = 0;
      let failedCount = 0;
      for (const [index, item] of items.entries()) {
        if (index > 0 && interval > 0) await new Promise((resolve) => setTimeout(resolve, interval * 1_000));
        try {
          const result = await sendMessage("downloadTorrent", item) as { downloadStatus?: string } | undefined;
          if (result?.downloadStatus === "failed") failedCount += 1;
          else if (result?.downloadStatus === "pending") pendingCount += 1;
          else successCount += 1;
        } catch {
          failedCount += 1;
        }
      }
      return { status: failedCount ? "partial_failure" : "executed", totalCount: items.length, successCount, pendingCount, failedCount };
    }
    case "reseed.delete":
      {
        const requested = Array.isArray(value.taskIds)
          ? value.taskIds.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().slice(0, 240))
          : [];
        const fallback = typeof value.taskId === "string" && value.taskId.trim() ? [value.taskId.trim().slice(0, 240)] : [];
        const taskIds = [...new Set([...requested, ...fallback])];
        if (!taskIds.length) throw new Error("taskId or taskIds is required");
        if (taskIds.length > 100) throw new Error("At most 100 reseed tasks can be deleted per operation");
        const tasks = await sendMessage("getKeepUploadTasks", undefined);
        const targets = tasks.filter((task) => taskIds.includes(task.id));
        if (typeof value.expectedTaskRevision === "string" && (taskIds.length !== 1 || targets.length !== 1 ||
          value.expectedTaskRevision !== await getReseedTaskRevision(targets[0]))) {
          return { status: "conflict", totalCount: taskIds.length, successCount: 0, failedCount: taskIds.length };
        }
        if (value.expectedRevisions !== undefined && (targets.length !== taskIds.length ||
          JSON.stringify(value.expectedRevisions) !== JSON.stringify(await getReseedTaskRevisions(targets)))) {
          return { status: "conflict", totalCount: taskIds.length, successCount: 0, failedCount: taskIds.length };
        }
        const existing = new Set(targets.map((task) => task.id));
        let successCount = 0;
        let failedCount = 0;
        for (const taskId of taskIds) {
          if (!existing.has(taskId)) { failedCount += 1; continue; }
          try { await sendMessage("deleteKeepUploadTask", taskId); successCount += 1; }
          catch { failedCount += 1; }
        }
        return { status: failedCount ? "partial_failure" : "executed", totalCount: taskIds.length, successCount, failedCount };
      }
    case "reseed.clear": {
      if (value.expectedRevisions !== undefined) {
        const tasks = await sendMessage("getKeepUploadTasks", undefined);
        if (JSON.stringify(value.expectedRevisions) !== JSON.stringify(await getReseedTaskRevisions(tasks))) return { status: "conflict" };
      }
      await sendMessage("clearKeepUploadTasks", undefined);
      return { status: "executed" };
    }
    case "reseed.update": {
      const taskId = commandString(value, "taskId", 240);
      const tasks = await sendMessage("getKeepUploadTasks", undefined) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task) return { status: "not_found", taskId };
      if (typeof value.expectedTaskRevision === "string" && value.expectedTaskRevision !== await getReseedTaskRevision(task)) return { status: "conflict", taskId };
      const next = structuredClone(task);
      const changed: string[] = [];
      const options = { ...next.downloadOptions };
      if (typeof value.downloaderId === "string" && value.downloaderId.trim()) {
        const downloaderId = value.downloaderId.trim().slice(0, 240);
        const metadata = await sendMessage("getExtStorage", "metadata") as IMetadataPiniaStorageSchema;
        const downloader = metadata?.downloaders?.[downloaderId];
        if (!downloader) return { status: "not_found", taskId, downloaderId };
        options.downloaderId = downloaderId;
        options.clientName = downloader.name;
        changed.push("downloaderId");
      }
      if (typeof value.savePath === "string") {
        options.savePath = value.savePath.slice(0, 500) || undefined;
        changed.push("savePath");
      }
      const addTorrentOptions = { ...(options.addTorrentOptions ?? {}) };
      if (typeof value.label === "string") {
        addTorrentOptions.label = value.label.slice(0, 200) || undefined;
        changed.push("label");
      }
      if (typeof value.autoStart === "boolean") {
        addTorrentOptions.addAtPaused = !value.autoStart;
        changed.push("autoStart");
      }
      if (!changed.length) throw new Error("at least one reseed option is required");
      options.addTorrentOptions = addTorrentOptions;
      next.downloadOptions = options;
      await sendMessage("updateKeepUploadTask", next);
      return { status: "executed", taskId, changed };
    }
    case "reseed.set_base": {
      const taskId = commandString(value, "taskId", 240);
      const itemIndex = Number(value.itemIndex);
      const tasks = await sendMessage("getKeepUploadTasks", undefined) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task || !Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= task.items.length) {
        return { status: "not_found", taskId, itemIndex };
      }
      if (typeof value.expectedItemsSignature === "string" && value.expectedItemsSignature !== getReseedItemsSignature(task.items)) {
        return { status: "conflict", taskId, reason: "reseed task members changed" };
      }
      if (typeof value.expectedTaskRevision === "string" && value.expectedTaskRevision !== await getReseedTaskRevision(task)) return { status: "conflict", taskId };
      if (itemIndex === 0) return { status: "no_change", taskId, itemIndex };
      const metadata = await sendMessage("getExtStorage", "metadata") as IMetadataPiniaStorageSchema;
      const target = reseedBaseTarget(metadata, task, itemIndex);
      if (typeof value.expectedTargetRevision === "string" && value.expectedTargetRevision !== await getReseedTargetRevision(target)) return { status: "conflict", taskId };
      const next = structuredClone(task);
      const selected = next.items[itemIndex];
      next.items.splice(itemIndex, 1);
      next.items.unshift(selected);
      next.title = selected.title;
      next.size = selected.size;
      next.downloadOptions = target;
      await sendMessage("updateKeepUploadTask", next);
      return { status: "executed", taskId, itemIndex };
    }
    case "reseed.send": {
      const taskId = commandString(value, "taskId", 240);
      const mode = value.mode === "base" || value.mode === "others" || value.mode === "all" ? value.mode : undefined;
      if (!mode) throw new Error("mode must be base, others, or all");
      const tasks = await sendMessage("getKeepUploadTasks", undefined) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task) return { status: "not_found", taskId };
      if (typeof value.expectedTaskRevision === "string" && value.expectedTaskRevision !== await getReseedTaskRevision(task)) return { status: "conflict", taskId };
      if (typeof value.expectedItemsSignature === "string" && value.expectedItemsSignature !== getReseedItemsSignature(task.items)) {
        return { status: "conflict", taskId, reason: "reseed task members changed" };
      }
      const selectedItems = mode === "base" ? task.items.slice(0, 1) : mode === "others" ? task.items.slice(1) : task.items.slice();
      if (!selectedItems.length) return { status: "no_change", taskId, mode, totalCount: 0 };
      const metadata = await sendMessage("getExtStorage", "metadata") as IMetadataPiniaStorageSchema;
      const downloaderId = task.downloadOptions.downloaderId;
      const downloader = metadata?.downloaders?.[downloaderId];
      if (!downloader) return { status: "not_found", taskId, downloaderId };
      const siteNameMap = metadata?.siteNameMap ?? {};
      const now = new Date();
      const items: IDownloadTorrentOption[] = selectedItems.map((item) => {
        const addTorrentOptions = {
          localDownload: true,
          addAtPaused: !(downloader.feature?.DefaultAutoStart ?? true),
          savePath: task.downloadOptions.savePath || "",
          ...task.downloadOptions.addTorrentOptions,
        };
        const replacements: Record<string, string> = {
          "torrent.title": item.title,
          "torrent.subTitle": item.subTitle ?? "",
          "torrent.category": String(item.category ?? ""),
          "torrent.site": item.site,
          "torrent.siteName": siteNameMap[item.site] ?? item.site,
          "date:YYYY": String(now.getFullYear()),
          "date:MM": String(now.getMonth() + 1).padStart(2, "0"),
          "date:DD": String(now.getDate()).padStart(2, "0"),
        };
        for (const key of ["savePath", "label"] as const) {
          if (!addTorrentOptions[key]) continue;
          for (const [placeholder, replacement] of Object.entries(replacements)) {
            addTorrentOptions[key] = addTorrentOptions[key]!.replaceAll(`$${placeholder}$`, replacement);
          }
        }
        return {
          torrent: { site: item.site, title: item.title, subTitle: item.subTitle, link: item.url, url: item.link, size: item.size },
          downloaderId,
          addTorrentOptions,
        };
      });
      const result = await executeLocalCommand("download_history.retry", { items });
      return { ...(result && typeof result === "object" ? result : {}), taskId, mode };
    }
    case "reseed.copy_links": {
      const taskId = commandString(value, "taskId", 240);
      const tasks = await sendMessage("getKeepUploadTasks", undefined) as IKeepUploadTask[];
      const task = tasks.find((item) => item && item.id === taskId);
      if (!task) return { status: "not_found", taskId };
      if (typeof value.expectedTaskRevision === "string" && value.expectedTaskRevision !== await getReseedTaskRevision(task)) return { status: "conflict", taskId };
      if (typeof value.expectedItemsSignature === "string" && value.expectedItemsSignature !== getReseedItemsSignature(task.items)) {
        return { status: "conflict", taskId, reason: "reseed task members changed" };
      }
      const urls = task.items.map((item) => item.url).filter((url): url is string => typeof url === "string" && Boolean(url.trim()));
      if (!urls.length) return { status: "no_change", taskId, totalCount: 0 };
      const copied = copyTextToClipboard(urls.join("\n"));
      return copied ? { status: "executed", taskId, copiedCount: urls.length } : { status: "failed", taskId, copiedCount: 0 };
    }
    case "downloaders.pause":
    case "downloaders.resume":
    case "downloaders.delete": {
      const downloaderId = commandString(value, "downloaderId", 160);
      const torrentIds = Array.isArray(value.torrentIds)
        ? commandStrings(value, "torrentIds")
        : [commandString(value, "torrentId", 240)];
      const removeData = command === "downloaders.delete" && value.removeData === true;
      let successCount = 0;
      const errors: string[] = [];
      for (const id of torrentIds) {
        const message = command === "downloaders.pause" ? "pauseClientTorrent" : command === "downloaders.resume" ? "resumeClientTorrent" : "deleteClientTorrent";
        try {
          const result = await sendMessage(message, { downloaderId, id, ...(command === "downloaders.delete" ? { removeData } : {}) });
          if (result && typeof result === "object" && (result as { success?: unknown }).success === true) successCount += 1;
          else errors.push(`${id}: operation failed`);
        } catch (error) {
          errors.push(`${id}: ${error instanceof Error ? error.message.slice(0, 160) : "operation failed"}`);
        }
      }
      return { status: successCount === torrentIds.length ? "executed" : "partial_failure", totalCount: torrentIds.length, successCount, failedCount: torrentIds.length - successCount, ...(errors.length ? { errors: errors.slice(0, 20) } : {}) };
    }
    case "backups.run": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const result = await sendMessage("runBackup", { backupServerId, trigger: "manual" });
      return { status: "queued", backupServerId, queued: result === true };
    }
    case "backups.cancel_retry": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const result = await sendMessage("cancelBackupRetry", backupServerId);
      return { status: result === true ? "executed" : "no_change", backupServerId, cancelled: result === true };
    }
    case "backups.export": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const fields = Array.isArray(value.backupFields) ? value.backupFields.filter((field): field is TBackupFields => typeof field === "string" && (BackupFields as readonly string[]).includes(field)).slice(0, BackupFields.length) : [];
      const trigger = value.trigger === "interval" || value.trigger === "userDataRefresh" ? value.trigger : "manual";
      const result = await sendMessage("exportBackupData", { backupServerId, backupFields: fields, trigger });
      const exported = result && typeof result === "object" ? result as unknown as Record<string, unknown> : {};
      return { status: exported.ok === true ? "executed" : "failed", local: exported.local === true, verifiedRemote: exported.verifiedRemote === true };
    }
    case "backups.restore": {
      const restoreData = value.restoreData;
      if (!restoreData || typeof restoreData !== "object" || Array.isArray(restoreData)) throw new Error("restoreData is required");
      const rawOptions = value.restoreOptions && typeof value.restoreOptions === "object" && !Array.isArray(value.restoreOptions) ? value.restoreOptions as Record<string, unknown> : {};
      const restoreOptions: IRestoreOptions = {
        fields: Array.isArray(rawOptions.fields) ? rawOptions.fields.filter((field): field is TBackupFields => typeof field === "string" && (BackupFields as readonly string[]).includes(field)) : undefined,
        expandCookieMinutes: typeof rawOptions.expandCookieMinutes === "number" && Number.isFinite(rawOptions.expandCookieMinutes) ? Math.max(-1, Math.min(525_600, rawOptions.expandCookieMinutes)) : undefined,
        keepExistUserInfo: typeof rawOptions.keepExistUserInfo === "boolean" ? rawOptions.keepExistUserInfo : undefined,
      };
      await sendMessage("restoreBackupData", { restoreData: restoreData as IBackupData, restoreOptions });
      return { status: "executed", fields: restoreOptions.fields ?? [] };
    }
    case "backups.delete": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const path = commandString(value, "path", 2_000);
      const deleted = await sendMessage("deleteBackupHistory", { backupServerId, path });
      return { status: deleted === true ? "executed" : "not_found", backupServerId };
    }
    case "backups.cleanup": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const previewToken = commandString(value, "previewToken", 240);
      const paths = commandStrings(value, "paths", 100);
      const result = await sendMessage("executeBackupCleanup", { backupServerId, previewToken, paths, includeLegacyOnce: value.includeLegacyOnce === true });
      return { status: result?.status === "completed" ? "executed" : result?.status === "partial" ? "partial_failure" : "failed", ...(result && typeof result === "object" ? { deletedCount: result.deletedCount, failedCount: result.failedCount, skippedCount: result.skippedCount } : {}) };
    }
    case "backups.cleanup_resume": {
      const backupServerId = commandString(value, "backupServerId", 240);
      const runId = commandString(value, "runId", 240);
      const result = await sendMessage("resumeBackupCleanup", { backupServerId, runId });
      return { status: result?.status === "completed" ? "executed" : result?.status === "partial" ? "partial_failure" : "failed", ...(result && typeof result === "object" ? { deletedCount: result.deletedCount, failedCount: result.failedCount, skippedCount: result.skippedCount } : {}) };
    }
    case "movies.cache_clear":
      await Promise.all([sendMessage("clearMovieEntityCache", undefined), sendMessage("clearSocialInformationCache", undefined)]);
      return { status: "executed" };
    case "browser.open_options":
    case "browser.search":
      return await executeBrowserCommand((type, data) => sendMessage(type as any, data as any), command, commandInput(value));
    case "downloader_configs.save":
    case "downloader_configs.delete":
    case "download_defaults.save_local":
    case "site_configs.save":
    case "site_configs.delete":
    case "site_download_profiles.save_local":
    case "site_download_profiles.delete_local":
    case "search_solutions.save":
    case "search_solutions.enabled":
    case "search_solutions.default":
    case "search_solutions.copy":
    case "search_solutions.delete":
    case "search_solutions.import":
    case "search_solutions.export":
      return await executeConfigurationCommand(command, value, (type, data) => sendMessage(type as any, data as any));
    case "backup_servers.save":
    case "backup_servers.test":
    case "backup_servers.delete":
      return await backupCommandService.execute(command, value);
  }
  throw new Error("Unsupported PTPP command");
}

let reseedMutationTail: Promise<unknown> = Promise.resolve();
function executeCommand(command: TMcpCommandName, input: unknown) {
  if (command !== "reseed.create" && command !== "reseed.update" && command !== "reseed.set_base" && command !== "reseed.delete" && command !== "reseed.clear") {
    return executeLocalCommand(command, input);
  }
  // All UI/MCP mutations read and replace the same storage object.
  const execution = reseedMutationTail.then(() => executeLocalCommand(command, input));
  reseedMutationTail = execution.catch(() => undefined);
  return execution;
}

onMessage("executePtpCommand", async ({ data }) => {
  const requestedCommand = data?.command;
  if (typeof requestedCommand !== "string" || !Object.hasOwn(commandSummaries, requestedCommand)) throw new Error("Unknown PTPP command");
  const command = requestedCommand as TMcpCommandName;
  const source = data.source ?? "ui";
  const input = data.input;
  const capability = `ptpp.command.${command}`;
  // MCP action handlers already have the durable proposal/execute wrapper.
  // UI and scheduler calls enter here after their own visible confirmation.
  if (source === "mcp" || source === "ai") return await executeCommand(command, input);
  try {
    const result = await executeCommand(command, input);
    const classified = classifyMcpOperationOutcome(result);
    await operationService.recordCompleted({
      capability,
      source,
      scope: "local-command",
      summary: commandSummaries[command],
      status: classified.status,
      ...(classified.result ? { result: classified.result } : {}),
      ...(classified.error ? { error: classified.error } : {}),
    });
    return result;
  } catch (error) {
    await operationService.recordCompleted({
      capability,
      source,
      scope: "local-command",
      summary: commandSummaries[command],
      status: "failed",
      error: { code: "action_failed", message: "操作未成功，请在对应页面核对业务状态。" },
    });
    throw error;
  }
});

async function observeMcpProposal(
  request: import("@/shared/mcpBridge.ts").IMcpToolRequest,
  descriptor: IMcpCapabilityDescriptor | undefined,
  handler: ((input: unknown, request?: import("@/shared/mcpBridge.ts").IMcpToolRequest) => Promise<unknown>) | undefined,
): Promise<unknown> {
  const result = await handler?.(request.input, request);
  const item = result && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : undefined;
  if (descriptor && typeof item?.confirmationId === "string" && (item.status === "confirmation_required" || item.status === "proposal")) {
    // A settings preview is exposed as a query, but its confirmation token is
    // bound to the separate apply capability. Audit the execution capability
    // so the later approved request can consume this pending record.
    const executionCapability = typeof item.executionCapability === "string" && capabilityDescriptors.some((candidate) => candidate.id === item.executionCapability)
      ? item.executionCapability
      : request.capability;
    const executionDescriptor = capabilityDescriptors.find((candidate) => candidate.id === executionCapability);
    await operationService.recordProposal({
      confirmationId: item.confirmationId,
      capability: executionCapability,
      source: "mcp",
      summary: mcpOperationLabel(executionCapability, executionDescriptor?.description ?? descriptor.description),
      expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : undefined,
    });
    if (item.diff !== undefined) return { ...item, diff: redactOperationDiff(item.diff) };
  }
  return result;
}

class BridgeHttpError extends Error {
  constructor(readonly status: number, detail?: string) {
    super(detail ? `MCP bridge 返回 HTTP ${status}：${detail}` : `MCP bridge 返回 HTTP ${status}`);
  }
}

async function requestWithConfig<T>(
  config: IMcpBridgeConfig,
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const baseUrl = normalizeBridgeUrl(config.bridgeUrl);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  // An assistant turn may include several local capability calls followed by
  // another model request. Keep that turn budget separate from the short
  // connection/poll timeout; otherwise useful multi-step answers are cut off.
  const requestBudget = path === "/v1/assistant" ? 180_000 : timeoutMs(config.timeoutMs);
  const timer = setTimeout(() => controller.abort(), requestBudget);
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      credentials: "omit",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(config.bridgeToken.trim() ? { Authorization: `Bearer ${config.bridgeToken.trim()}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const payload = (await response.json().catch(() => undefined)) as { ok?: boolean; error?: string } | undefined;
    // Never echo an arbitrary remote error body; it may contain submitted
    // credentials or a private provider URL. Only fixed bridge texts are shown.
    if (!response.ok) throw new BridgeHttpError(response.status, safeBridgeErrorMessage(payload?.error));
    if (payload?.ok !== true) throw safeError("MCP bridge 返回了无效响应");
    return payload as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw safeError("MCP bridge 请求超时");
    if (error instanceof Error && /^MCP bridge/.test(error.message)) throw error;
    throw safeError("MCP bridge 连接失败，请检查服务是否已启动");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

const sessionManager = new McpSessionManager<IMcpBridgeConfig>({
  open: async (config, signal) => {
    const instanceId = await getInstanceId();
    const result = await requestWithConfig<IMcpSessionOpenResponse>(
      config,
      "/v1/session/open",
      {
        protocol: PROTOCOL_VERSION,
        extensionId: chrome.runtime.id,
        extensionVersion: EXTENSION_VERSION,
        browser: runtimeBrowserName(),
        ...(instanceId ? { instanceId } : {}),
        capabilities: capabilityDescriptors,
      } satisfies IMcpSessionOpenRequest,
      signal,
    );
    if (
      result.protocol !== PROTOCOL_VERSION ||
      typeof result.sessionId !== "string" ||
      !result.sessionId ||
      !Array.isArray(result.capabilities)
    ) {
      throw safeError("MCP bridge 返回了无效会话");
    }
    return result;
  },
  poll: async (config, id, signal) => {
    const result = await requestWithConfig<IMcpSessionPollResponse>(
      config,
      `/v1/session/${encodeURIComponent(id)}/poll`,
      // Keep the server's long poll shorter than the configured HTTP timeout.
      { timeoutMs: Math.min(25_000, Math.max(0, timeoutMs(config.timeoutMs) - 500)) },
      signal,
    );
    return result.request;
  },
  respond: async (config, id, result, signal) => {
    await requestWithConfig(config, `/v1/session/${encodeURIComponent(id)}/response`, result, signal);
  },
  close: async (config, id) => {
    await requestWithConfig({ ...config, timeoutMs: 1_000 }, `/v1/session/${encodeURIComponent(id)}/close`, {});
  },
  execute: (request) => {
    const descriptor = capabilityDescriptors.find((item) => item.id === request.capability);
    const handler = capabilityHandlers.get(request.capability);
    const approvedAction = descriptor?.kind === "action" && typeof request.confirmationId === "string" && Boolean(request.confirmationToken);
    if (!approvedAction) return executeBoundedCapability(
      request,
      async (input) => await observeMcpProposal({ ...request, input }, descriptor, handler),
      descriptor?.maxResultBytes,
    );
    return executeBoundedCapability(
      request,
      async (input) => await operationService.execute({
        confirmationId: request.confirmationId!,
        capability: request.capability,
        source: "mcp",
        summary: mcpOperationLabel(request.capability, descriptor?.description),
      }, async () => await handler?.(input, request)),
      descriptor?.maxResultBytes,
    );
  },
  isSessionGone: (error) => error instanceof BridgeHttpError && [404, 410].includes(error.status),
});

let configRevision = 0;

async function syncSessionConfig(): Promise<IMcpSessionOpenResponse | undefined> {
  const revision = ++configRevision;
  const config = await getConfig();
  // Two storage reads can complete out of order; only the newest one wins.
  if (revision !== configRevision) return undefined;
  if (!config.mcp?.enabled) return sessionManager.configure(undefined);
  try {
    const snapshot = { ...config.mcp, bridgeUrl: normalizeBridgeUrl(config.mcp.bridgeUrl) };
    return sessionManager.configure(snapshot, JSON.stringify(snapshot));
  } catch (error) {
    sessionManager.stop();
    throw error;
  }
}

async function requestBridge<T>(path: string, body: unknown): Promise<T> {
  const config = await getConfig();
  if (!config.mcp?.enabled) throw safeError("MCP bridge 未启用");
  return requestWithConfig(config.mcp, path, body);
}

function bridgeRequest(data: IAiAssistRequest): IAiAssistRequest {
  return {
    mode: data.mode,
    ...(typeof data.conversationId === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(data.conversationId) ? { conversationId: data.conversationId } : {}),
    ...(typeof data.prompt === "string" ? { prompt: data.prompt.trim().slice(0, 4_000) } : {}),
    ...(sanitizeAiHistory(data.history).length ? { history: sanitizeAiHistory(data.history) } : {}),
    ...(data.context ? { context: sanitizeAiContext(data.context) } : {}),
  };
}

async function handshake(allowDisabled = false): Promise<IMcpBridgeStatus> {
  const config = await getConfig();
  const base = defaultStatus(config);
  if (!allowDisabled && !config.mcp?.enabled) {
    sessionManager.stop();
    return base;
  }
  try {
    const result = await requestWithConfig<IMcpBridgeHandshakeResponse>(config.mcp, "/v1/handshake", {
      protocol: PROTOCOL_VERSION,
      extensionId: chrome.runtime.id,
      extensionVersion: EXTENSION_VERSION,
      browser: runtimeBrowserName(),
      requestedCapabilities: ["assistant.chat", "assistant.test"],
    } satisfies IMcpBridgeHandshakeRequest);
    // Testing an unchecked configuration verifies connectivity only. It must
    // not leave an active data-export session behind while MCP is disabled.
    const session = await syncSessionConfig();
    return {
      enabled: config.mcp?.enabled === true,
      connected: result.ok === true,
      status: result.status === "ready" ? "ready" : "degraded",
      protocol: result.protocol,
      serverVersion: result.serverVersion,
      capabilities: session?.capabilities?.map((item) => item.id) ?? result.capabilities ?? [],
    };
  } catch (error) {
    return { ...base, lastError: error instanceof Error ? error.message : "MCP bridge 连接失败" };
  }
}

async function requestAiAssistant(data: IAiAssistRequest): Promise<IAiAssistResponse> {
  const session = await syncSessionConfig();
  if (!session) throw safeError("MCP bridge 会话暂不可用，请检查连接后重试");
  const response = await requestBridge<{ ok: true; text: string; model?: string; pendingConfirmations?: unknown }>("/v1/assistant", {
    ...bridgeRequest(data),
    sessionId: session.sessionId,
  });
  if (!response.text?.trim()) throw safeError("MCP bridge 没有返回可显示的内容");
  const pendingConfirmations = Array.isArray(response.pendingConfirmations)
    ? response.pendingConfirmations
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .slice(0, 5)
        .map((item) => ({
          confirmationId: typeof item.confirmationId === "string" ? item.confirmationId.slice(0, 200) : "",
          capability: typeof item.capability === "string" ? item.capability.slice(0, 100) : "",
          input: item.input && typeof item.input === "object" && !Array.isArray(item.input) ? item.input as Record<string, unknown> : {},
          summary: typeof item.summary === "string" ? item.summary.slice(0, 500) : "",
          diff: redactOperationDiff(item.diff),
          expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : 0,
        }))
        .filter((item) => item.confirmationId && item.capability && (!item.expiresAt || item.expiresAt > Date.now()))
    : undefined;
  return { text: response.text.trim().slice(0, 12_000), model: response.model, ...(pendingConfirmations?.length ? { pendingConfirmations } : {}) };
}

onMessage("runAiAssistant", async ({ data }) => requestAiAssistant(data));
onMessage("confirmMcpAction", async ({ data }) => {
  try {
    const result = await executeStoredMcpConfirmation(data.confirmationId, {
      getExecution: (id) => confirmationStore.getExecution(id),
      getSession: () => syncSessionConfig(),
      approve: (id, scope) => confirmationStore.approve(id, scope),
      request: async (session, proposal) => await requestBridge<{ ok?: boolean; result?: unknown; error?: { message?: string } }>(
        `/v1/session/${encodeURIComponent(session.sessionId)}/request`,
        { capability: proposal.capability, input: proposal.input, confirmationId: proposal.confirmationId, confirmationToken: proposal.token },
      ),
    });
    if (result.status === "missing") {
      await operationService.decide(data.confirmationId, "expired");
      return { ok: false, error: "确认请求已过期、已取消或不再匹配" };
    }
    if (result.status === "session_unavailable") return { ok: false, error: "MCP bridge 会话暂不可用" };
    if (result.status === "approval_expired") {
      await operationService.decide(data.confirmationId, "expired");
      return { ok: false, error: "确认请求已过期、已取消或不再匹配" };
    }
    const response = result.result;
    return { ok: response.ok === true, result: response.result, ...(response.error?.message ? { error: response.error.message } : {}) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "确认操作失败" };
  }
});
onMessage("cancelMcpAction", async ({ data }) => {
  const revoked = confirmationStore.revoke(data.confirmationId);
  if (revoked) await operationService.decide(data.confirmationId, "cancelled");
  return revoked;
});
onMessage("getMcpPendingConfirmations", async () => confirmationStore.listForUi());
onMessage("getMcpOperations", async ({ data }) => {
  const requested = Number(data?.limit);
  const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.floor(requested))) : 10;
  const requestedOffset = Number(data?.offset);
  const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0;
  const status = parseMcpOperationStatus(data?.status);
  const page = await operationService.list({ limit, offset, status });
  return page.items.map(publicOperation);
});
onMessage("getMcpBridgeStatus", async () => handshake(false));
onMessage("testMcpBridge", async () => handshake(true));
onMessage("syncMcpBridgeConfig", async () => {
  await syncSessionConfig();
});
onMessage("setMcpPageContext", async ({ data }) => {
  prunePageContexts();
  const registration = data as IMcpPageContextRegistration;
  const instanceId = typeof registration.instanceId === "string" && registration.instanceId.trim() ? registration.instanceId.trim().slice(0, 160) : "legacy";
  const key = pageContextKey(registration.page, instanceId);
  if (registration.context || registration.state) {
    // A page can publish its table snapshot and AI summary independently.
    // Preserve the other channel, but replace snapshots to clear closed forms.
    const previous = pageContexts.get(key);
    const context = registration.context !== undefined ? sanitizeAiContext(registration.context) : previous?.context;
    const state = registration.state !== undefined ? sanitizeMcpPageState(registration.state) : previous?.state;
    if (context || state) {
      pageContexts.set(key, { page: registration.page, instanceId, context, state, updatedAt: Date.now() });
      prunePageContexts();
    }
    else pageContexts.delete(key);
  } else {
    pageContexts.delete(key);
  }
});
onMessage("consumeMcpSearchPresentation", async ({ data }) => {
  if (!mcpSearch.consumePresentation) return { status: "expired" as const };
  return await mcpSearch.consumePresentation(data);
});
onMessage("clearMcpSearchViewFilter", async ({ data }) => {
  const instanceId = data?.instanceId;
  if (typeof instanceId !== "string" || !instanceId) return false;
  const result = await mcpSearch.handlers.get("ptpp.search.filter")?.({ instanceId, filters: {} });
  return (result as { status?: string } | undefined)?.status === "applied";
});

// The background storage-change notification is immediate. A low-frequency
// local check also recovers when the service worker/offscreen is recreated or
// a storage notification was missed; it does not query any PT site.
void syncSessionConfig().catch(() => undefined);
setInterval(() => {
  void syncSessionConfig().catch(() => undefined);
}, 5_000);

export { sanitizeAiContext };
