import { onMessage, sendMessage } from "@/messages.ts";
import type { IConfigPiniaStorageSchema } from "@/shared/types.ts";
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
import { createMcpSearchCapabilities } from "./mcpSearchCapabilities.ts";
import { createMcpSettingsCapabilities } from "./mcpSettingsCapabilities.ts";
import { createMcpReadCapabilities } from "./mcpReadCapabilities.ts";
import { createMcpActionCapabilities } from "./mcpActionCapabilities.ts";
import { createMcpWriteCapabilities } from "./mcpWriteCapabilities.ts";
import { createMcpDownloaderCapabilities } from "./mcpDownloaderCapabilities.ts";
import { createMcpSiteCapabilities } from "./mcpSiteCapabilities.ts";
import { createMcpSearchSolutionCapabilities } from "./mcpSearchSolutionCapabilities.ts";
import { createMcpUserDataHistoryCapabilities } from "./mcpUserDataHistoryCapabilities.ts";
import { McpConfirmationStore } from "./mcpConfirmation.ts";
import { McpOperationService } from "./mcpOperationService.ts";

const PROTOCOL_VERSION = 1 as const;

// Offscreen documents expose only a subset of the Chrome runtime API in some
// MV3 builds (notably `getManifest` may be absent).  The build already embeds
// the exact extension version used by the manifest, so use that stable value
// for bridge identification instead of probing the runtime API.
const EXTENSION_VERSION = __EXT_VERSION__.replace(/^v/, "");

const PAGE_CONTEXT_FIELDS = ["searchKey", "torrentTitles", "torrentResults", "siteSummary", "failures"] as const;
type TPageContext = NonNullable<IAiAssistRequest["context"]>;
type TPageName = TMcpPageName;
const PAGE_NAMES = ["search", "my-data", "snapshot", "download-history", "collection", "reseed", "downloaders"] as const;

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
];
const mcpBusiness = createMcpBusinessCapabilities((type, data) => sendMessage(type as any, data as any));
const confirmationStore = new McpConfirmationStore();
const mcpSearch = createMcpSearchCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpSettings = createMcpSettingsCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpRead = createMcpReadCapabilities((type, data) => sendMessage(type as any, data as any));
const mcpActions = createMcpActionCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpWrites = createMcpWriteCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpDownloaders = createMcpDownloaderCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpSites = createMcpSiteCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpSearchSolutions = createMcpSearchSolutionCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
const mcpUserHistory = createMcpUserDataHistoryCapabilities((type, data) => sendMessage(type as any, data as any), { confirmationStore });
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

capabilityDescriptors.push(
  {
    id: "ptpp.operations.list",
    version: 1,
    kind: "query",
    sensitivity: "private",
    description: "分页读取 MCP 写操作的安全结果摘要，不返回原始参数、凭据或完整业务响应。",
    confirmation: "none",
    inputSchema: { type: "object", properties: { offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false },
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
    inputSchema: { type: "object", properties: { operationId: { type: "string", minLength: 1, maxLength: 200 } }, required: ["operationId"], additionalProperties: false },
    outputSchema: { type: "object" },
    maxResultBytes: 32_768,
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
  const result: TPageContext = {};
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
  browser: __BROWSER__,
  capabilities: capabilityDescriptors.map((item) => item.id),
}));
registerCapability("ptpp.page_context", async (input) => {
  prunePageContexts();
  const request = parsePageContextInput(input);
  const page = request.page ?? "search";
  const stored = request.instanceId ? pageContexts.get(pageContextKey(page, request.instanceId)) : latestPageContext(page);
  return {
    page,
    instanceId: stored?.instanceId,
    available: Boolean(stored),
    state: stored?.state,
    context: limitPageContext(stored?.context, request),
  };
});
registerCapability("ptpp.operations.list", async (input) => {
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
  return await operationService.list({ offset: Number(value.offset), limit: Number(value.limit) });
});
registerCapability("ptpp.operations.get", async (input) => {
  const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const operationId = typeof value.operationId === "string" ? value.operationId.trim().slice(0, 200) : "";
  if (!operationId) throw safeError("operationId is required");
  return { operation: await operationService.get(operationId) };
});

function safeError(message: string): Error {
  return new Error(message);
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

async function getConfig(): Promise<IConfigPiniaStorageSchema> {
  return (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema;
}

const operationService = new McpOperationService({
  load: async () => await sendMessage("getExtStorage", "mcpOperations"),
  save: async (snapshot) => { await sendMessage("setExtStorage", { key: "mcpOperations", value: snapshot }); },
  retentionDays: 30,
  maxRecords: 2_000,
});

const commandSummaries: Record<TMcpCommandName, string> = {
  "snapshots.rename": "重命名搜索快照",
  "snapshots.delete": "删除搜索快照",
  "snapshots.clear": "清空搜索快照",
  "collections.remove": "删除收藏项目",
  "collections.update": "修改收藏项目",
  "collections.clear": "清空收藏项目",
  "collections.group_create": "创建收藏分组",
  "collections.group_update": "修改收藏分组",
  "collections.group_delete": "删除收藏分组",
  "collections.group_assign": "调整收藏分组成员",
  "collections.group_default": "设置默认收藏分组",
  "download_history.delete": "删除下载历史",
  "download_history.clear": "清空下载历史",
  "reseed.delete": "删除辅种任务",
  "reseed.clear": "清空辅种任务",
  "downloaders.pause": "暂停下载器任务",
  "downloaders.resume": "继续下载器任务",
  "downloaders.delete": "删除下载器任务",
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

async function executeLocalCommand(command: TMcpCommandName, input: unknown): Promise<unknown> {
  const value = commandInput(input);
  switch (command) {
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
    case "reseed.delete":
      await sendMessage("deleteKeepUploadTask", commandString(value, "taskId", 240));
      return { status: "executed" };
    case "reseed.clear":
      await sendMessage("clearKeepUploadTasks", undefined);
      return { status: "executed" };
    case "downloaders.pause":
    case "downloaders.resume":
    case "downloaders.delete": {
      const downloaderId = commandString(value, "downloaderId", 160);
      const torrentIds = Array.isArray(value.torrentIds)
        ? commandStrings(value, "torrentIds")
        : [commandString(value, "torrentId", 240)];
      const removeData = command === "downloaders.delete" && value.removeData === true;
      let successCount = 0;
      for (const id of torrentIds) {
        const message = command === "downloaders.pause" ? "pauseClientTorrent" : command === "downloaders.resume" ? "resumeClientTorrent" : "deleteClientTorrent";
        const result = await sendMessage(message, { downloaderId, id, ...(command === "downloaders.delete" ? { removeData } : {}) });
        if (result && typeof result === "object" && (result as { success?: unknown }).success === true) successCount += 1;
      }
      return { status: successCount === torrentIds.length ? "executed" : "partial_failure", totalCount: torrentIds.length, successCount, failedCount: torrentIds.length - successCount };
    }
  }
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
  if (source === "mcp" || source === "ai") return await executeLocalCommand(command, input);
  try {
    const result = await executeLocalCommand(command, input);
    const resultObject = result && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : undefined;
    const partial = resultObject?.status === "partial_failure" || (typeof resultObject?.failedCount === "number" && resultObject.failedCount > 0);
    await operationService.recordCompleted({
      capability,
      source,
      scope: "local-command",
      summary: commandSummaries[command],
      status: partial ? "failed" : "done",
      result: {
        status: partial ? "partial_failure" : "executed",
        success: !partial,
        ...(typeof resultObject?.totalCount === "number" ? { totalCount: resultObject.totalCount } : {}),
        ...(typeof resultObject?.successCount === "number" ? { successCount: resultObject.successCount } : {}),
        ...(typeof resultObject?.failedCount === "number" ? { failedCount: resultObject.failedCount } : {}),
      },
      ...(partial ? { error: { code: "partial_failure", message: "部分项目执行失败，请核对各项结果。" } } : {}),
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
      summary: executionDescriptor?.description ?? descriptor.description,
      expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : undefined,
    });
  }
  return result;
}

class BridgeHttpError extends Error {
  constructor(readonly status: number) {
    super(`MCP bridge 返回 HTTP ${status}`);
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
    // Never echo a remote error body; it may contain submitted credentials or
    // a private provider URL. A structured status is sufficient for retry.
    if (!response.ok) throw new BridgeHttpError(response.status);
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
    const result = await requestWithConfig<IMcpSessionOpenResponse>(
      config,
      "/v1/session/open",
      {
        protocol: PROTOCOL_VERSION,
        extensionId: chrome.runtime.id,
        extensionVersion: EXTENSION_VERSION,
        browser: __BROWSER__,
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
        summary: descriptor?.description,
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
      browser: __BROWSER__,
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
          diff: item.diff,
          expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : 0,
        }))
        .filter((item) => item.confirmationId && item.capability && (!item.expiresAt || item.expiresAt > Date.now()))
    : undefined;
  return { text: response.text.trim().slice(0, 12_000), model: response.model, ...(pendingConfirmations?.length ? { pendingConfirmations } : {}) };
}

onMessage("runAiAssistant", async ({ data }) => requestAiAssistant(data));
onMessage("confirmMcpAction", async ({ data }) => {
  try {
    const token = confirmationStore.approve(data.confirmationId);
    if (!token) {
      await operationService.decide(data.confirmationId, "expired");
      return { ok: false, error: "确认请求已过期、已取消或不再匹配" };
    }
    const session = await syncSessionConfig();
    if (!session) return { ok: false, error: "MCP bridge 会话暂不可用" };
    const response = await requestBridge<{ ok?: boolean; result?: unknown; error?: { message?: string } }>(
      `/v1/session/${encodeURIComponent(session.sessionId)}/request`,
      { capability: data.capability, input: data.input, confirmationId: data.confirmationId, confirmationToken: token },
    );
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
    const context = registration.context ? sanitizeAiContext(registration.context) : undefined;
    const state = sanitizeMcpPageState(registration.state);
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

// The background storage-change notification is immediate. A low-frequency
// local check also recovers when the service worker/offscreen is recreated or
// a storage notification was missed; it does not query any PT site.
void syncSessionConfig().catch(() => undefined);
setInterval(() => {
  void syncSessionConfig().catch(() => undefined);
}, 5_000);

export { sanitizeAiContext };
