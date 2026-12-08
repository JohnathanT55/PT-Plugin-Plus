import { sendMessage } from "@/messages.ts";
import { type IConfigPiniaStorageSchema } from "@/shared/types.ts";
import { entityList, getBackupServer, getBackupServerMetaData } from "@ptd/backupServer";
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
import { createMcpOperationExport, parseMcpOperationStatus, redactOperationDiff, type IMcpOperationRecord } from "./mcpOperationService.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";
import type { IMcpReferenceStage } from "@/shared/mcpLocalReferences.ts";
import { createMcpFileCapabilities } from "./mcpFileCapabilities.ts";
import { createMcpContentCapabilities } from "./mcpContentCapabilities.ts";
import { createMcpUiCapabilities } from "./mcpUiCapabilities.ts";
import { mcpOperationLabel } from "@/shared/mcpOperationPresentation.ts";
import { runtimeBrowserName, safeBridgeErrorMessage } from "@/shared/runtimeBrowser.ts";
import { restoreBackupData } from "./backup.ts";
import { commandSummaries, executeCommand, operationService } from "./commandBus.ts";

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
const confirmationStore = new McpConfirmationStore();
const mcpFiles = createMcpFileCapabilities((type, data) => sendMessage(type as any, data as any), confirmationStore);
const mcpContent = createMcpContentCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpUi = createMcpUiCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore, extensionVersion: EXTENSION_VERSION });
const searchView = createMcpSearchViewRegistry();
const mcpBusiness = createMcpBusinessCapabilities(
  (type, data) => sendMessage(type as any, data as any),
  publishUserDataRefreshProgress,
);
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
let recoveryTimer: ReturnType<typeof setInterval> | undefined;

function ensureRecoveryTimer() {
  if (recoveryTimer !== undefined) return;
  recoveryTimer = setInterval(() => {
    void syncSessionConfig().catch(() => undefined);
  }, 5_000);
}

function stopRecoveryTimer() {
  if (recoveryTimer === undefined) return;
  clearInterval(recoveryTimer);
  recoveryTimer = undefined;
}

async function syncSessionConfig(): Promise<IMcpSessionOpenResponse | undefined> {
  const revision = ++configRevision;
  const config = await getConfig();
  // Two storage reads can complete out of order; only the newest one wins.
  if (revision !== configRevision) return undefined;
  if (!config.mcp?.enabled) {
    stopRecoveryTimer();
    return sessionManager.configure(undefined);
  }
  ensureRecoveryTimer();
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

async function confirmAction(data: { confirmationId: string }) {
  try {
    const result = await executeStoredMcpConfirmation(data.confirmationId, {
      getExecution: (id) => confirmationStore.getExecution(id),
      getSession: () => syncSessionConfig(),
      approve: (id, scope) => confirmationStore.approve(id, scope),
      request: async (session, proposal) =>
        await requestBridge<{ ok?: boolean; result?: unknown; error?: { message?: string } }>(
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
}

async function cancelAction(data: { confirmationId: string }) {
  const revoked = confirmationStore.revoke(data.confirmationId);
  if (revoked) await operationService.decide(data.confirmationId, "cancelled");
  return revoked;
}

async function getPendingConfirmations() {
  return confirmationStore.listForUi();
}

async function getOperations(data?: { limit?: number; offset?: number; status?: "pending" | "running" | "done" | "failed" | "unknown" }) {
  const requested = Number(data?.limit);
  const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.floor(requested))) : 10;
  const requestedOffset = Number(data?.offset);
  const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0;
  const status = parseMcpOperationStatus(data?.status);
  const page = await operationService.list({ limit, offset, status });
  return page.items.map(publicOperation);
}

async function setPageContext(data: IMcpPageContextRegistration) {
  prunePageContexts();
  const registration = data;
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
    } else pageContexts.delete(key);
  } else {
    pageContexts.delete(key);
  }
}

async function consumeSearchPresentation(data: string) {
  if (!mcpSearch.consumePresentation) return { status: "expired" as const };
  return await mcpSearch.consumePresentation(data);
}

async function clearSearchViewFilter(data: { instanceId: string }) {
  const instanceId = data?.instanceId;
  if (typeof instanceId !== "string" || !instanceId) return false;
  const result = await mcpSearch.handlers.get("ptpp.search.filter")?.({ instanceId, filters: {} });
  return (result as { status?: string } | undefined)?.status === "applied";
}

export const mcpBridgeRuntime = {
  stageLocalReference: async (data: IMcpReferenceStage) =>
    mcpLocalReferences.put(data.kind, data.value, { targetId: data.targetId }),
  releaseLocalReference: async (ref: string) => mcpLocalReferences.remove(ref),
  runAiAssistant: requestAiAssistant,
  confirmAction,
  cancelAction,
  getPendingConfirmations,
  getOperations,
  getBridgeStatus: () => handshake(false),
  testBridge: () => handshake(true),
  syncSessionConfig,
  setPageContext,
  consumeSearchPresentation,
  clearSearchViewFilter,
};

export { sanitizeAiContext };
