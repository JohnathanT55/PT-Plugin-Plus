import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMetadataPiniaStorageSchema, IDownloaderMetadata } from "@/shared/types.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { McpConfirmationStore } from "./mcpConfirmation.ts";
import { redactMcpText } from "@/shared/mcpRedaction.ts";

type JsonObject = Record<string, unknown>;

interface Options {
  confirmationStore: McpConfirmationStore;
}

const idSchema = { type: "string", minLength: 1, maxLength: 160 };
const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const patchSchema = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1, maxLength: 160 },
    sortIndex: { type: "number", minimum: -10_000, maximum: 10_000 },
    autoFlushStatus: { type: "number", minimum: 0, maximum: 86_400 },
    feature: {
      type: "object",
      properties: { CustomPath: { type: "boolean" }, DefaultAutoStart: { type: "boolean" } },
      additionalProperties: false,
    },
    excludedSites: { type: "array", items: { type: "string", minLength: 1, maxLength: 160 }, maxItems: 500 },
  },
  additionalProperties: false,
};

const listSchema = objectSchema({
  query: { type: "string", maxLength: 160 },
  enabled: { type: "boolean" },
  offset: { type: "integer", minimum: 0 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
});

function record(input: unknown): JsonObject {
  return input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
}

function requiredId(input: unknown, key = "downloaderId"): string {
  const value = record(input)[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value.trim().slice(0, 160);
}

function page(input: unknown) {
  const value = record(input);
  const offset = Number(value.offset);
  const limit = Number(value.limit);
  return {
    offset: Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0,
    limit: Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 25,
  };
}

function safeDownloaderSummary(config: IDownloaderMetadata, defaultId?: string) {
  return {
    id: config.id,
    name: typeof config.name === "string" ? redactMcpText(config.name, 160) : "",
    type: typeof config.type === "string" ? config.type.slice(0, 80) : "",
    enabled: config.enabled === true,
    sortIndex: typeof config.sortIndex === "number" && Number.isFinite(config.sortIndex) ? config.sortIndex : undefined,
    autoFlushStatus: typeof config.autoFlushStatus === "number" && Number.isFinite(config.autoFlushStatus) ? config.autoFlushStatus : undefined,
    isDefault: config.id === defaultId,
    hasAddress: typeof config.address === "string" && config.address.length > 0,
    hasUsername: typeof config.username === "string" && config.username.length > 0,
    hasPassword: typeof config.password === "string" && config.password.length > 0,
    features: {
      customPath: config.feature?.CustomPath === true,
      defaultAutoStart: config.feature?.DefaultAutoStart === true,
    },
    excludedSiteCount: Array.isArray(config.excludedSites) ? config.excludedSites.length : 0,
    suggestedFolderCount: Array.isArray(config.suggestFolders) ? config.suggestFolders.length : 0,
    suggestedTagCount: Array.isArray(config.suggestTags) ? config.suggestTags.length : 0,
  };
}

function patchDownloader(config: IDownloaderMetadata, rawPatch: unknown): { patch: JsonObject; next: IDownloaderMetadata } {
  const value = record(rawPatch);
  const patch: JsonObject = {};
  const next = structuredClone(config);
  if (typeof value.name === "string") {
    const name = value.name.trim().slice(0, 160);
    if (!name) throw new Error("name must not be empty");
    next.name = name; patch.name = name;
  }
  if (value.sortIndex !== undefined) {
    if (typeof value.sortIndex !== "number" || !Number.isFinite(value.sortIndex) || value.sortIndex < -10_000 || value.sortIndex > 10_000) throw new Error("sortIndex is invalid");
    next.sortIndex = value.sortIndex; patch.sortIndex = value.sortIndex;
  }
  if (value.autoFlushStatus !== undefined) {
    if (typeof value.autoFlushStatus !== "number" || !Number.isFinite(value.autoFlushStatus) || value.autoFlushStatus < 0 || value.autoFlushStatus > 86_400) throw new Error("autoFlushStatus is invalid");
    next.autoFlushStatus = value.autoFlushStatus; patch.autoFlushStatus = value.autoFlushStatus;
  }
  if (value.feature !== undefined) {
    const feature = record(value.feature);
    const nextFeature = { ...(next.feature ?? {}) } as Record<string, boolean>;
    const safeFeature: JsonObject = {};
    for (const key of ["CustomPath", "DefaultAutoStart"] as const) {
      if (feature[key] === undefined) continue;
      if (typeof feature[key] !== "boolean") throw new Error(`feature.${key} must be boolean`);
      nextFeature[key] = feature[key]; safeFeature[key] = feature[key];
    }
    next.feature = nextFeature; patch.feature = safeFeature;
  }
  if (value.excludedSites !== undefined) {
    if (!Array.isArray(value.excludedSites) || value.excludedSites.length > 500 || value.excludedSites.some((item) => typeof item !== "string" || !item.trim())) throw new Error("excludedSites is invalid");
    next.excludedSites = [...new Set(value.excludedSites.map((item) => String(item).trim().slice(0, 160)))];
    patch.excludedSites = next.excludedSites;
  }
  if (!Object.keys(patch).length) throw new Error("patch must contain a supported non-sensitive downloader field");
  return { patch, next };
}

function downloaderMap(metadata: IMetadataPiniaStorageSchema): Record<string, IDownloaderMetadata> {
  return metadata.downloaders ?? {};
}

function profileCount(metadata: IMetadataPiniaStorageSchema, downloaderId: string): number {
  return Object.values(metadata.siteDownloadProfiles ?? {}).filter((profile) => Boolean(profile.byDownloader?.[downloaderId])).length;
}

export function createMcpDownloaderCapabilities(sendMessage: TMcpMessage, options: Options): IMcpBusinessRegistry {
  const definitions: Array<{ id: TMcpCapabilityName; kind: "query" | "action"; description: string; inputSchema: Record<string, unknown>; confirmation: "none" | "required" }> = [
    { id: "ptpp.downloader_configs.list", kind: "query", description: "读取下载服务器安全摘要；地址、用户名、密码和本地路径只返回是否配置或数量。", inputSchema: listSchema, confirmation: "none" },
    { id: "ptpp.downloader_configs.form", kind: "query", description: "读取下载服务器表单字段和非敏感当前值；敏感字段只返回配置状态。", inputSchema: objectSchema({ downloaderId: idSchema }), confirmation: "none" },
    { id: "ptpp.downloader_configs.test", kind: "query", description: "测试指定下载服务器连接并返回脱敏状态。", inputSchema: objectSchema({ downloaderId: idSchema }, ["downloaderId"]), confirmation: "none" },
    { id: "ptpp.downloader_configs.save", kind: "action", description: "保存指定下载服务器的非敏感字段；地址、用户名、密码和高级路径仍需在 PTPP 页面中编辑。", inputSchema: objectSchema({ downloaderId: idSchema, patch: patchSchema }, ["downloaderId", "patch"]), confirmation: "required" },
    { id: "ptpp.downloader_configs.enabled", kind: "action", description: "启用或停用指定下载服务器；必须明确确认。", inputSchema: objectSchema({ downloaderId: idSchema, enabled: { type: "boolean" } }, ["downloaderId", "enabled"]), confirmation: "required" },
    { id: "ptpp.downloader_configs.delete", kind: "action", description: "删除下载服务器并清理默认下载器和站点下载绑定；必须明确确认。", inputSchema: objectSchema({ downloaderId: idSchema }, ["downloaderId"]), confirmation: "required" },
    { id: "ptpp.download_defaults.save", kind: "action", description: "设置默认下载服务器；必须明确确认。", inputSchema: objectSchema({ downloaderId: idSchema }, ["downloaderId"]), confirmation: "required" },
  ];
  const descriptors: IMcpCapabilityDescriptor[] = definitions.map((item) => ({ id: item.id, version: 1, kind: item.kind, sensitivity: "private", description: item.description, confirmation: item.confirmation, inputSchema: item.inputSchema, outputSchema: { type: "object" }, maxResultBytes: 65_536 }));
  const handlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
  const read = async () => structuredClone(await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const save = async (metadata: IMetadataPiniaStorageSchema) => { await sendMessage("setExtStorage", { key: "metadata", value: metadata }); };
  const guarded = async (capability: TMcpCapabilityName, input: JsonObject, request: IMcpToolRequest | undefined, summary: string, diff: unknown, run: () => Promise<unknown>) => {
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? options.confirmationStore.consume(token, capability, input) : undefined;
    if (!approved) {
      const pending = options.confirmationStore.create(capability, input, summary, diff);
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, requiresConfirmation: true };
    }
    try {
      const result = await run();
      return { status: "executed", capability, result };
    } catch (error) {
      return { status: "failed", capability, error: error instanceof Error ? redactMcpText(error.message, 240) : "operation failed" };
    }
  };

  handlers.set("ptpp.downloader_configs.list", async (input) => {
    const metadata = await read(); const defaults = metadata.defaultDownloader?.id; const value = record(input); const query = typeof value.query === "string" ? value.query.trim().toLocaleLowerCase() : ""; const enabled = typeof value.enabled === "boolean" ? value.enabled : undefined; const items = Object.values(downloaderMap(metadata)).map((config) => safeDownloaderSummary(config, defaults)).filter((item) => enabled === undefined || item.enabled === enabled).filter((item) => !query || `${item.id} ${item.name} ${item.type}`.toLocaleLowerCase().includes(query)); const { offset, limit } = page(input); return { items: items.slice(offset, offset + limit), total: items.length, offset, limit, ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}) };
  });
  handlers.set("ptpp.downloader_configs.form", async (input) => {
    const metadata = await read(); const value = record(input); const downloaderId = typeof value.downloaderId === "string" ? value.downloaderId.trim() : ""; const config = downloaderId ? downloaderMap(metadata)[downloaderId] : undefined;
    return {
      mode: config ? "edit" : "create",
      downloaderId: config?.id,
      fields: [
        { path: "type", writable: !config, sensitive: false, schema: { type: "string", minLength: 1, maxLength: 80 } },
        { path: "name", writable: true, sensitive: false, schema: { type: "string", minLength: 1, maxLength: 160 } },
        { path: "address", writable: false, sensitive: true, writeHint: "在 PTPP 页面本地填写", schema: { type: "string" } },
        { path: "username", writable: false, sensitive: true, writeHint: "在 PTPP 页面本地填写", schema: { type: "string" } },
        { path: "password", writable: false, sensitive: true, writeHint: "在 PTPP 页面本地填写", schema: { type: "string" } },
        { path: "enabled", writable: true, sensitive: false, schema: { type: "boolean" } },
        { path: "sortIndex", writable: true, sensitive: false, schema: { type: "number", minimum: -10_000, maximum: 10_000 } },
        { path: "autoFlushStatus", writable: true, sensitive: false, schema: { type: "number", minimum: 0, maximum: 86_400 } },
        { path: "feature.CustomPath", writable: true, sensitive: false, schema: { type: "boolean" } },
        { path: "feature.DefaultAutoStart", writable: true, sensitive: false, schema: { type: "boolean" } },
        { path: "excludedSites", writable: true, sensitive: false, schema: { type: "array", maxItems: 500 } },
      ],
      current: config ? safeDownloaderSummary(config, metadata.defaultDownloader?.id) : undefined,
      credentialsExcluded: true,
    };
  });
  handlers.set("ptpp.downloader_configs.test", async (input) => {
    const metadata = await read(); const downloaderId = requiredId(input); if (!downloaderMap(metadata)[downloaderId]) return { status: "not_found", downloaderId }; const result = await sendMessage("getDownloaderStatus", downloaderId); const item = record(result); return { downloaderId, status: item.success === true ? "ok" : "error", action: typeof item.action === "string" ? item.action : "status", error: typeof item.error === "string" ? redactMcpText(item.error, 240) : undefined };
  });
  handlers.set("ptpp.downloader_configs.save", async (raw, request) => {
    const value = record(raw); const downloaderId = requiredId(value); const metadata = await read(); const current = downloaderMap(metadata)[downloaderId]; if (!current) return { status: "not_found", downloaderId }; const { patch, next } = patchDownloader(current, value.patch); const input = { downloaderId, patch }; return guarded("ptpp.downloader_configs.save", input, request, "保存下载服务器非敏感设置", Object.entries(patch).map(([path, after]) => ({ path, before: "当前值", after })), async () => { const nextMetadata = structuredClone(metadata); nextMetadata.downloaders[downloaderId] = next; await save(nextMetadata); return { downloaderId, changed: Object.keys(patch) }; });
  });
  handlers.set("ptpp.downloader_configs.enabled", async (raw, request) => {
    const value = record(raw); const downloaderId = requiredId(value); if (typeof value.enabled !== "boolean") throw new Error("enabled is required"); const enabled = value.enabled as boolean; const metadata = await read(); const current = downloaderMap(metadata)[downloaderId]; if (!current) return { status: "not_found", downloaderId }; const input = { downloaderId, enabled }; return guarded("ptpp.downloader_configs.enabled", input, request, enabled ? "启用下载服务器" : "停用下载服务器", [{ path: "enabled", before: current.enabled === true, after: enabled }], async () => { const nextMetadata = structuredClone(metadata); nextMetadata.downloaders[downloaderId] = { ...current, enabled }; await save(nextMetadata); return { downloaderId, enabled }; });
  });
  handlers.set("ptpp.downloader_configs.delete", async (raw, request) => {
    const downloaderId = requiredId(raw); const metadata = await read(); const current = downloaderMap(metadata)[downloaderId]; if (!current) return { status: "not_found", downloaderId }; const references = profileCount(metadata, downloaderId); const input = { downloaderId }; return guarded("ptpp.downloader_configs.delete", input, request, "删除下载服务器并清理绑定", [{ path: "downloaderId", before: downloaderId, after: "删除" }, { path: "siteDownloadProfiles", before: references, after: 0 }], async () => { const nextMetadata = structuredClone(metadata); delete nextMetadata.downloaders[downloaderId]; if (nextMetadata.defaultDownloader?.id === downloaderId) nextMetadata.defaultDownloader = {}; for (const profile of Object.values(nextMetadata.siteDownloadProfiles ?? {})) { if (profile.byDownloader?.[downloaderId]) delete profile.byDownloader[downloaderId]; if (profile.defaultDownloaderId === downloaderId) delete profile.defaultDownloaderId; } await save(nextMetadata); return { downloaderId, removedProfiles: references }; });
  });
  handlers.set("ptpp.download_defaults.save", async (raw, request) => {
    const downloaderId = requiredId(raw); const metadata = await read(); const current = downloaderMap(metadata)[downloaderId]; if (!current) return { status: "not_found", downloaderId }; const previous = metadata.defaultDownloader?.id; const input = { downloaderId }; return guarded("ptpp.download_defaults.save", input, request, "设置默认下载服务器", [{ path: "defaultDownloaderId", before: previous, after: downloaderId }], async () => { const nextMetadata = structuredClone(metadata); nextMetadata.defaultDownloader = { id: downloaderId }; await save(nextMetadata); return { downloaderId }; });
  });
  return { descriptors, handlers };
}
