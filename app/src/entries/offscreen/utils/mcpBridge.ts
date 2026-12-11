import { sendMessage } from "@/messages.ts";
import { sanitizeAiContext, type IAiAssistRequest, type IAiAssistResponse } from "@/shared/aiAssistant.ts";
import type {
  IMcpBridgeConfig,
  IMcpBridgeHandshakeRequest,
  IMcpBridgeHandshakeResponse,
  IMcpBridgeStatus,
  IMcpCapabilityDescriptor,
  IMcpSessionOpenRequest,
  IMcpSessionOpenResponse,
  IMcpSessionPollResponse,
  IMcpToolRequest,
  TMcpCapabilityName,
} from "@/shared/mcpBridge.ts";
import type { IMcpReferenceStage } from "@/shared/mcpLocalReferences.ts";
import { mcpOperationLabel } from "@/shared/mcpOperationPresentation.ts";
import { MCP_SEARCH_VIEW_PORT } from "@/shared/mcpSearchView.ts";
import type { IMcpUserDataRefreshProgress } from "@/shared/mcpUserDataRefreshProgress.ts";
import { runtimeBrowserName } from "@/shared/runtimeBrowser.ts";
import type { IConfigPiniaStorageSchema } from "@/shared/types.ts";
import { entityList, getBackupServer, getBackupServerMetaData } from "@ptd/backupServer";

import { restoreBackupData } from "./backup.ts";
import { operationService } from "./commandBus.ts";
import { createMcpActionCapabilities } from "./mcpActionCapabilities.ts";
import { createMcpBackupCapabilities } from "./mcpBackupCapabilities.ts";
import { observeMcpProposal, operationDescriptors, publicOperation, registerOperationCapabilities } from "./mcpBridge/operations.ts";
import {
  createPageContextStore,
  limitPageContext,
  PAGE_CONTEXT_FIELDS,
  PAGE_NAMES,
  parsePageContextInput,
  ROUTE_CATALOG,
} from "./mcpBridge/pageContext.ts";
import {
  BridgeHttpError,
  buildAiAssistantRequest,
  defaultStatus,
  getInstanceId,
  normalizeBridgeUrl,
  PROTOCOL_VERSION,
  requestWithConfig,
  safeError,
  sanitizePendingConfirmations,
  timeoutMs,
} from "./mcpBridge/transport.ts";
import { createMcpBusinessCapabilities } from "./mcpBusinessCapabilities.ts";
import { executeStoredMcpConfirmation, McpConfirmationStore } from "./mcpConfirmation.ts";
import { createMcpContentCapabilities } from "./mcpContentCapabilities.ts";
import { createMcpDownloaderCapabilities } from "./mcpDownloaderCapabilities.ts";
import { createMcpFileCapabilities } from "./mcpFileCapabilities.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";
import { parseMcpOperationStatus } from "./mcpOperationService.ts";
import { createMcpReadCapabilities } from "./mcpReadCapabilities.ts";
import { createMcpSearchCapabilities } from "./mcpSearchCapabilities.ts";
import { createMcpSearchSolutionCapabilities } from "./mcpSearchSolutionCapabilities.ts";
import { createMcpSearchViewRegistry } from "./mcpSearchViewRegistry.ts";
import { executeBoundedCapability, McpSessionManager } from "./mcpSession.ts";
import { createMcpSettingsCapabilities } from "./mcpSettingsCapabilities.ts";
import { createMcpSiteCapabilities } from "./mcpSiteCapabilities.ts";
import { createMcpUiCapabilities } from "./mcpUiCapabilities.ts";
import { createMcpUserDataHistoryCapabilities } from "./mcpUserDataHistoryCapabilities.ts";
import { createMcpWriteCapabilities } from "./mcpWriteCapabilities.ts";

// Offscreen documents expose only a subset of the Chrome runtime API in some
// MV3 builds (notably `getManifest` may be absent). Embed the exact manifest
// version at build time instead of probing runtime APIs.
const EXTENSION_VERSION = __EXT_VERSION__.replace(/^v/, "");

const pageContextStore = createPageContextStore();

const coreDescriptors: IMcpCapabilityDescriptor[] = [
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
    .then(async () => {
      await sendMessage("setMcpUserDataRefreshProgress", progress ?? null);
    })
    .catch(() => undefined);
}

const send = (type: string, data?: unknown) => sendMessage(type as any, data as any);
const confirmationStore = new McpConfirmationStore();
const searchView = createMcpSearchViewRegistry();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== MCP_SEARCH_VIEW_PORT) return;
  const from = port.sender?.url?.split(/[?#]/, 1)[0];
  if (port.sender?.id !== chrome.runtime.id || from !== chrome.runtime.getURL("src/entries/options/index.html")) return;
  searchView.attach(port);
});

const mcpSearch = createMcpSearchCapabilities(send, { confirmationStore, view: searchView });
const registries = [
  createMcpBusinessCapabilities(send, publishUserDataRefreshProgress),
  mcpSearch,
  createMcpSettingsCapabilities(send, { confirmationStore }),
  createMcpReadCapabilities(send),
  createMcpActionCapabilities(send, { confirmationStore }),
  createMcpWriteCapabilities(send, { confirmationStore }),
  createMcpDownloaderCapabilities(send, { confirmationStore }),
  createMcpSiteCapabilities(send, { confirmationStore }),
  createMcpSearchSolutionCapabilities(send, { confirmationStore }),
  createMcpUserDataHistoryCapabilities(send, { confirmationStore }),
  createMcpBackupCapabilities(send, {
    confirmationStore,
    references: mcpLocalReferences,
    getMetadata: (type) => getBackupServerMetaData(type),
    serverTypes: entityList,
    testServer: async (server) => await (await getBackupServer(server)).ping(),
    restoreBackup: restoreBackupData,
  }),
  createMcpFileCapabilities(send, confirmationStore),
  createMcpContentCapabilities(send, { confirmationStore }),
  createMcpUiCapabilities(send, { confirmationStore, extensionVersion: EXTENSION_VERSION }),
];

const capabilityDescriptors: IMcpCapabilityDescriptor[] = [
  ...coreDescriptors,
  ...registries.flatMap((registry) => registry.descriptors),
  ...operationDescriptors,
];

const capabilityHandlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
for (const registry of registries) {
  registry.handlers.forEach((handler, id) => capabilityHandlers.set(id, handler));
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
  const request = parsePageContextInput(input);
  const page = request.page ?? "search";
  const stored = pageContextStore.get(page, request.instanceId);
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

registerCapability("ptpp.ui.routes", async () => ({
  routes: ROUTE_CATALOG.map((item) => ({ ...item })),
  count: ROUTE_CATALOG.length,
}));

registerCapability("ptpp.ui.open", async (input) => {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const route = typeof value.route === "string" ? value.route : "";
  const target = ROUTE_CATALOG.find((item) => item.id === route);
  if (!target) throw safeError("route is not a supported PTPP page");
  await sendMessage("openOptionsPage", { path: target.path, reuseExisting: true });
  return { status: "opened", route: target.id };
});

registerOperationCapabilities(registerCapability, operationService, confirmationStore);

async function getConfig(): Promise<IConfigPiniaStorageSchema> {
  return (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema;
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
    const approvedAction =
      descriptor?.kind === "action" && typeof request.confirmationId === "string" && Boolean(request.confirmationToken);
    if (!approvedAction) {
      return executeBoundedCapability(
        request,
        async (input) =>
          await observeMcpProposal({ ...request, input }, descriptor, handler, capabilityDescriptors, operationService),
        descriptor?.maxResultBytes,
      );
    }
    return executeBoundedCapability(
      request,
      async (input) =>
        await operationService.execute(
          {
            confirmationId: request.confirmationId!,
            capability: request.capability,
            source: "mcp",
            summary: mcpOperationLabel(request.capability, descriptor?.description),
          },
          async () => await handler?.(input, request),
        ),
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
  const response = await requestBridge<{ ok: true; text: string; model?: string; pendingConfirmations?: unknown }>(
    "/v1/assistant",
    { ...buildAiAssistantRequest(data), sessionId: session.sessionId },
  );
  if (!response.text?.trim()) throw safeError("MCP bridge 没有返回可显示的内容");
  const pendingConfirmations = sanitizePendingConfirmations(response.pendingConfirmations);
  return {
    text: response.text.trim().slice(0, 12_000),
    model: response.model,
    ...(pendingConfirmations ? { pendingConfirmations } : {}),
  };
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
          {
            capability: proposal.capability,
            input: proposal.input,
            confirmationId: proposal.confirmationId,
            confirmationToken: proposal.token,
          },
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
    return {
      ok: response.ok === true,
      result: response.result,
      ...(response.error?.message ? { error: response.error.message } : {}),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "确认操作失败" };
  }
}

async function cancelAction(data: { confirmationId: string }) {
  const revoked = confirmationStore.revoke(data.confirmationId);
  if (revoked) await operationService.decide(data.confirmationId, "cancelled");
  return revoked;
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
  getPendingConfirmations: async () => confirmationStore.listForUi(),
  getOperations: async (data?: {
    limit?: number;
    offset?: number;
    status?: "pending" | "running" | "done" | "failed" | "unknown";
  }) => {
    const requested = Number(data?.limit);
    const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.floor(requested))) : 10;
    const requestedOffset = Number(data?.offset);
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0;
    const page = await operationService.list({ limit, offset, status: parseMcpOperationStatus(data?.status) });
    return page.items.map(publicOperation);
  },
  getBridgeStatus: () => handshake(false),
  testBridge: () => handshake(true),
  syncSessionConfig,
  setPageContext: async (data: Parameters<typeof pageContextStore.set>[0]) => pageContextStore.set(data),
  consumeSearchPresentation: async (data: string) =>
    mcpSearch.consumePresentation ? await mcpSearch.consumePresentation(data) : ({ status: "expired" } as const),
  clearSearchViewFilter,
};

export { sanitizeAiContext };
