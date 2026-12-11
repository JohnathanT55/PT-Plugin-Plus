import { sendMessage } from "@/messages.ts";
import { sanitizeAiContext, sanitizeAiHistory, type IAiAssistRequest } from "@/shared/aiAssistant.ts";
import type { IMcpBridgeConfig, IMcpBridgeStatus } from "@/shared/mcpBridge.ts";
import { safeBridgeErrorMessage } from "@/shared/runtimeBrowser.ts";
import type { IConfigPiniaStorageSchema } from "@/shared/types.ts";
import { redactOperationDiff } from "../mcpOperationService.ts";

export const PROTOCOL_VERSION = 1 as const;

export function safeError(message: string): Error {
  return new Error(message);
}

export function normalizeBridgeUrl(input: string): string {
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

export function timeoutMs(value: unknown): number {
  const normalized = Number(value);
  return Number.isFinite(normalized) ? Math.min(60_000, Math.max(1_000, Math.round(normalized))) : 30_000;
}

export function defaultStatus(config: IConfigPiniaStorageSchema): IMcpBridgeStatus {
  return {
    enabled: config.mcp?.enabled === true,
    connected: false,
    status: config.mcp?.enabled === true ? "error" : "disabled",
    capabilities: [],
  };
}

let instanceIdPromise: Promise<string | undefined> | undefined;

/** Stable random id of this profile's install; never derived from user data. */
export async function getInstanceId(): Promise<string | undefined> {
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

export class BridgeHttpError extends Error {
  constructor(
    readonly status: number,
    detail?: string,
  ) {
    super(detail ? `MCP bridge 返回 HTTP ${status}：${detail}` : `MCP bridge 返回 HTTP ${status}`);
  }
}

export async function requestWithConfig<T>(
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

export function buildAiAssistantRequest(data: IAiAssistRequest): IAiAssistRequest {
  return {
    mode: data.mode,
    ...(typeof data.conversationId === "string" &&
    /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(data.conversationId)
      ? { conversationId: data.conversationId }
      : {}),
    ...(typeof data.prompt === "string" ? { prompt: data.prompt.trim().slice(0, 4_000) } : {}),
    ...(sanitizeAiHistory(data.history).length ? { history: sanitizeAiHistory(data.history) } : {}),
    ...(data.context ? { context: sanitizeAiContext(data.context) } : {}),
  };
}

export function sanitizePendingConfirmations(raw: unknown) {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .slice(0, 5)
    .map((item) => ({
      confirmationId: typeof item.confirmationId === "string" ? item.confirmationId.slice(0, 200) : "",
      capability: typeof item.capability === "string" ? item.capability.slice(0, 100) : "",
      input:
        item.input && typeof item.input === "object" && !Array.isArray(item.input)
          ? (item.input as Record<string, unknown>)
          : {},
      summary: typeof item.summary === "string" ? item.summary.slice(0, 500) : "",
      diff: redactOperationDiff(item.diff),
      expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : 0,
    }))
    .filter((item) => item.confirmationId && item.capability && (!item.expiresAt || item.expiresAt > Date.now()));
  return items.length ? items : undefined;
}
