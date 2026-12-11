import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IConfigPiniaStorageSchema, supportThemeType } from "@/shared/types.ts";
import { redactMcpText } from "@/shared/mcpRedaction.ts";
import { McpConfirmationStore } from "./mcpConfirmation.ts";
import { createMcpMutationGuard } from "./mcpMutationPipeline.ts";

type Json = Record<string, any>;
type Send = (type: string, data?: any) => Promise<any>;
type Handler = (input: unknown, request?: IMcpToolRequest) => Promise<unknown>;
const themes = ["auto", "light", "dark"] as const;
const helpTopics = ["technology-stack", "special-thank", "wiki", "faq"] as const;
const routes: Record<string, string> = {
  "technology-stack": "/technology-stack",
  "special-thank": "/special-thank",
};
const helpUrls: Record<string, string> = {
  wiki: "https://github.com/JohnathanT55/PT-Plugin-Plus/wiki",
  faq: "https://github.com/pt-plugins/PT-depiler/discussions/316",
};

function object(value: unknown): Json { return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {}; }
function safeLog(value: unknown): Json | undefined {
  const item = object(value);
  if (typeof item.msg !== "string") return undefined;
  const result: Json = { msg: redactMcpText(item.msg, 1000) };
  if (typeof item.id === "string") result.id = item.id.slice(0, 120);
  if (typeof item.time === "number" && Number.isFinite(item.time)) result.time = item.time;
  if (typeof item.level === "string" && ["log", "trace", "debug", "info", "warn", "error"].includes(item.level)) result.level = item.level;
  if (typeof item.module === "string") result.module = redactMcpText(item.module, 120);
  return result;
}

export function createMcpUiCapabilities(send: Send, options: { confirmationStore: McpConfirmationStore; extensionVersion: string }) {
  const guard = createMcpMutationGuard(options.confirmationStore);
  const descriptors: IMcpCapabilityDescriptor[] = [];
  const handlers = new Map<TMcpCapabilityName, Handler>();
  const register = (name: TMcpCapabilityName, kind: "query" | "action", description: string, inputSchema: Json, handler: Handler, confirmation: "none" | "required" = "none", sensitivity: "public" | "account" | "private" = "private") => {
    descriptors.push({ id: name, version: 1, kind, description, inputSchema, outputSchema: { type: "object" }, sensitivity, confirmation, maxResultBytes: 65_536 });
    handlers.set(name, handler);
  };

  register("ptpp.logs.list", "query", "读取脱敏的 PTPP 运行日志摘要；不返回日志 data、凭据或原始对象。", {
    type: "object", properties: { offset: { type: "integer", minimum: 0, maximum: 500 }, limit: { type: "integer", minimum: 1, maximum: 100 }, level: { enum: ["log", "trace", "debug", "info", "warn", "error"] } }, additionalProperties: false,
  }, async (input) => {
    const value = object(input); const offset = Number.isInteger(value.offset) ? Math.max(0, Math.min(500, value.offset)) : 0; const limit = Number.isInteger(value.limit) ? Math.max(1, Math.min(100, value.limit)) : 50;
    const logs = await send("getLogger", undefined) as unknown[];
    const projected = (Array.isArray(logs) ? logs : []).map(safeLog).filter((item): item is Json => Boolean(item)).filter((item) => !value.level || item.level === value.level);
    return { total: projected.length, offset, limit, items: projected.slice(offset, offset + limit) };
  }, "none", "account");
  register("ptpp.logs.get", "query", "读取单条脱敏 PTPP 日志；不返回 data、凭据或原始对象。", { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 120 } }, required: ["id"], additionalProperties: false }, async (input) => {
    const id = object(input).id; if (typeof id !== "string" || !id.trim()) throw new Error("id is required");
    const logs = await send("getLogger", undefined) as unknown[]; const found = (Array.isArray(logs) ? logs : []).map(safeLog).find((item) => item?.id === id.trim());
    return found ? { status: "ok", item: found } : { status: "not_found" };
  }, "none", "account");
  register("ptpp.about.info", "query", "读取 PTPP 版本、产品仓库和帮助入口。", { type: "object", additionalProperties: false }, async () => ({ status: "ok", product: "PT-Plugin-Plus", version: options.extensionVersion, manifestVersion: 3, repository: "https://github.com/JohnathanT55/PT-Plugin-Plus", wiki: helpUrls.wiki }), "none", "public");
  register("ptpp.help.open", "action", "打开固定的 PTPP 帮助页面或迁移 FAQ；不接受任意 URL。", { type: "object", properties: { topic: { enum: helpTopics } }, required: ["topic"], additionalProperties: false }, async (input) => {
    const topic = object(input).topic; if (!helpTopics.includes(topic)) throw new Error("Unsupported help topic");
    if (routes[topic]) { await send("openOptionsPage", { path: routes[topic], reuseExisting: true }); return { status: "opened", topic }; }
    await send("openSiteTabs", [helpUrls[topic]]); return { status: "opened", topic };
  }, "none", "public");
  register("ptpp.ui.navigation", "action", "打开固定的 PTPP 内部页面；不接受外部 URL。", { type: "object", properties: { path: { enum: Object.values(routes) } }, required: ["path"], additionalProperties: false }, async (input) => {
    const path = object(input).path; if (!Object.values(routes).includes(path)) throw new Error("Unsupported navigation path");
    await send("openOptionsPage", { path, reuseExisting: true }); return { status: "opened", path };
  });
  register("ptpp.ui.theme", "query", "读取当前 PTPP 界面主题。", { type: "object", additionalProperties: false }, async () => { const config = await send("getExtStorage", "config") as IConfigPiniaStorageSchema; return { theme: themes.includes(config?.theme as any) ? config.theme : "auto" }; });
  register("ptpp.ui.theme.set", "action", "修改 PTPP 界面主题；应用前需要用户确认。", { type: "object", properties: { theme: { enum: themes } }, required: ["theme"], additionalProperties: false }, async (input, request) => {
    const theme = object(input).theme as supportThemeType; if (!themes.includes(theme)) throw new Error("Unsupported theme");
    const config = await send("getExtStorage", "config") as IConfigPiniaStorageSchema; const current = config?.theme ?? "auto"; if (current === theme) return { status: "no_change", theme };
    const canonical = { theme, before: current };
    return await guard.executeGuarded({
      capability: "ptpp.ui.theme.set",
      input: { theme },
      request,
      summary: `将界面主题改为 ${theme}`,
      diff: [{ path: "theme", before: current, after: theme }],
      includeProposalMetadata: true,
      rethrowErrors: true,
      run: async () => {
        await send("setExtStorage", { key: "config", value: { ...config, theme } });
        return { status: "applied", ...canonical };
      },
      formatSuccess: (result) => result,
    });
  }, "required");
  return { descriptors, handlers };
}
