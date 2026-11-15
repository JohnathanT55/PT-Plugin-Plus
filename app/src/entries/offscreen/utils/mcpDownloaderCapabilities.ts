import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMetadataPiniaStorageSchema, IDownloaderMetadata } from "@/shared/types.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { confirmationFingerprint, McpConfirmationStore } from "./mcpConfirmation.ts";
import { redactMcpText } from "@/shared/mcpRedaction.ts";
import type { TorrentClientMetaData } from "@ptd/downloader";
import { validateDownloaderConfiguration } from "@/shared/configurationValidation.ts";
import { executeConfigurationCommand } from "./mcpConfigurationService.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";

type JsonObject = Record<string, unknown>;

interface Options {
  confirmationStore: McpConfirmationStore;
  getDownloaderMetadata?: (type: string) => Promise<TorrentClientMetaData>;
  listDownloaderTypes?: () => Promise<string[]>;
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
    timeout: { type: "integer", minimum: 0, maximum: 600_000 },
    enabled: { type: "boolean" },
    suggestTags: { type: "array", items: { type: "string", maxLength: 120 }, maxItems: 500 },
    advanceAddTorrentOptions: { type: "object", description: "Fields must match the downloader's dynamic form schema" },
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

function patchDownloader(config: IDownloaderMetadata, rawPatch: unknown, definition: TorrentClientMetaData): { patch: JsonObject; next: IDownloaderMetadata } {
  const value = record(rawPatch);
  for (const key of Object.keys(value)) if (!Object.hasOwn(patchSchema.properties, key)) throw new Error("Unsupported downloader field");
  const patch: JsonObject = {};
  const next = structuredClone(config);
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") throw new Error("enabled must be boolean");
    next.enabled = value.enabled; patch.enabled = value.enabled;
  }
  if (value.timeout !== undefined) {
    if (!Number.isInteger(value.timeout) || Number(value.timeout) < 0 || Number(value.timeout) > 600_000) throw new Error("timeout is invalid");
    next.timeout = Number(value.timeout); patch.timeout = next.timeout;
  }
  if (value.suggestTags !== undefined) {
    if (!Array.isArray(value.suggestTags) || value.suggestTags.length > 500 || value.suggestTags.some((tag) => typeof tag !== "string" || tag.length > 120 || redactMcpText(tag, 120) !== tag)) throw new Error("suggestTags is invalid");
    next.suggestTags = [...new Set(value.suggestTags as string[])]; patch.suggestTags = next.suggestTags;
  }
  if (value.advanceAddTorrentOptions !== undefined) {
    const dynamic = record(value.advanceAddTorrentOptions);
    for (const [key, setting] of Object.entries(dynamic)) {
      const field = definition.advanceAddTorrentOptions?.find((item) => item.key === key);
      if (!field || typeof setting !== field.type || (typeof setting === "string" && (setting.length > 1_024 || redactMcpText(setting, 1_024) !== setting))) throw new Error("Invalid advanced downloader setting; use a localRef for private values");
    }
    next.advanceAddTorrentOptions = { ...next.advanceAddTorrentOptions, ...dynamic };
    patch.advanceAddTorrentOptions = dynamic;
  }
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
    if (Object.keys(feature).some((key) => !["CustomPath", "DefaultAutoStart"].includes(key))) throw new Error("Unknown downloader feature");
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
  const loadMetadata = options.getDownloaderMetadata ?? (async (type: string) => {
    try { return await (await import("@ptd/downloader")).getDownloaderMetaData(type); }
    catch { return { feature: { CustomPath: { allowed: true }, DefaultAutoStart: { allowed: true } } } as TorrentClientMetaData; }
  });
  const listTypes = options.listDownloaderTypes ?? (async () => { try { return (await import("@ptd/downloader")).entityList; } catch { return []; } });
  const definitions: Array<{ id: TMcpCapabilityName; kind: "query" | "action"; description: string; inputSchema: Record<string, unknown>; confirmation: "none" | "required" }> = [
    { id: "ptpp.downloader_configs.list", kind: "query", description: "读取下载服务器安全摘要；地址、用户名、密码和本地路径只返回是否配置或数量。", inputSchema: listSchema, confirmation: "none" },
    { id: "ptpp.downloader_configs.form", kind: "query", description: "读取下载器类型及动态表单；敏感字段通过 PTPP 页面暂存 localRef 修改，不回显原值。", inputSchema: objectSchema({ downloaderId: idSchema, type: idSchema }), confirmation: "none" },
    { id: "ptpp.downloader_configs.test", kind: "query", description: "测试指定下载服务器连接并返回脱敏状态。", inputSchema: objectSchema({ downloaderId: idSchema }, ["downloaderId"]), confirmation: "none" },
    { id: "ptpp.downloader_configs.save", kind: "action", description: "保存动态下载器字段，或使用页面已校验暂存的 localRef 创建/修改完整下载器；必须确认。", inputSchema: objectSchema({ downloaderId: idSchema, patch: patchSchema, localRef: idSchema }, ["downloaderId"]), confirmation: "required" },
    { id: "ptpp.downloader_configs.enabled", kind: "action", description: "启用或停用指定下载服务器；必须明确确认。", inputSchema: objectSchema({ downloaderId: idSchema, enabled: { type: "boolean" } }, ["downloaderId", "enabled"]), confirmation: "required" },
    { id: "ptpp.downloader_configs.delete", kind: "action", description: "删除下载服务器并清理默认下载器和站点下载绑定；必须明确确认。", inputSchema: objectSchema({ downloaderId: idSchema }, ["downloaderId"]), confirmation: "required" },
    { id: "ptpp.download_defaults.save", kind: "action", description: "设置默认下载服务器；目录及标签可通过 PTPP 页面暂存的 localRef 一并保存，不经 MCP 暴露。必须明确确认。", inputSchema: objectSchema({ downloaderId: idSchema, localRef: idSchema }, ["downloaderId"]), confirmation: "required" },
  ];
  const descriptors: IMcpCapabilityDescriptor[] = definitions.map((item) => ({ id: item.id, version: 1, kind: item.kind, sensitivity: "private", description: item.description, confirmation: item.confirmation, inputSchema: item.inputSchema, outputSchema: { type: "object" }, maxResultBytes: 65_536 }));
  const handlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
  const read = async () => structuredClone(await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const save = async (metadata: IMetadataPiniaStorageSchema) => { await sendMessage("setExtStorage", { key: "metadata", value: metadata }); };
  const revisions = new Map<string, string>();
  const guarded = async (capability: TMcpCapabilityName, input: JsonObject, request: IMcpToolRequest | undefined, summary: string, diff: unknown, run: () => Promise<unknown>, revision?: () => Promise<string>) => {
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? options.confirmationStore.consume(token, capability, input) : undefined;
    if (!approved) {
      const pending = options.confirmationStore.create(capability, input, summary, diff);
      if (revision) revisions.set(pending.confirmationId, await revision());
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, requiresConfirmation: true };
    }
    if (revision) {
      const expected = revisions.get(approved.confirmationId);
      revisions.delete(approved.confirmationId);
      if (expected !== await revision()) return { status: "conflict", capability, error: "下载器在确认期间发生变化，请重新确认" };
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
    if (downloaderId && !config) return { status: "not_found", downloaderId };
    const type = config?.type ?? (typeof value.type === "string" ? value.type : undefined);
    const definition = type ? await loadMetadata(type) : undefined;
    return {
      mode: config ? "edit" : "create",
      downloaderId: config?.id,
      types: await listTypes(),
      localReferenceKind: "downloader-config",
      createSupported: true,
      fields: [
        { path: "type", writable: !config, sensitive: false, schema: { type: "string", minLength: 1, maxLength: 80 } },
        { path: "name", writable: true, sensitive: false, schema: { type: "string", minLength: 1, maxLength: 160 } },
        { path: "address", writable: false, sensitive: true, writeHint: "在 PTPP 页面本地填写", schema: { type: "string" } },
        { path: "username", writable: false, sensitive: true, writeHint: "在 PTPP 页面本地填写", schema: { type: "string" } },
        { path: "password", writable: false, sensitive: true, writeHint: "在 PTPP 页面本地填写", schema: { type: "string" } },
        { path: "enabled", writable: true, sensitive: false, schema: { type: "boolean" } },
        { path: "sortIndex", writable: true, sensitive: false, schema: { type: "number", minimum: -10_000, maximum: 10_000 } },
        { path: "autoFlushStatus", writable: true, sensitive: false, schema: { type: "number", minimum: 0, maximum: 86_400 } },
        { path: "timeout", writable: true, sensitive: false, schema: patchSchema.properties.timeout },
        { path: "suggestTags", writable: true, sensitive: false, schema: patchSchema.properties.suggestTags },
        { path: "suggestFolders", writable: false, sensitive: true, writeHint: "使用页面暂存的 localRef", schema: { type: "array" } },
        { path: "feature.CustomPath", writable: true, sensitive: false, schema: { type: "boolean" } },
        { path: "feature.DefaultAutoStart", writable: true, sensitive: false, schema: { type: "boolean" } },
        { path: "excludedSites", writable: true, sensitive: false, schema: { type: "array", maxItems: 500 } },
        ...(definition?.advanceAddTorrentOptions ?? []).map((field) => ({ path: `advanceAddTorrentOptions.${field.key}`, label: field.name, writable: true, required: field.required === true, schema: { type: field.type }, current: config?.advanceAddTorrentOptions?.[field.key] === undefined ? field.defaultValue : typeof config.advanceAddTorrentOptions[field.key] === "string" ? redactMcpText(config.advanceAddTorrentOptions[field.key], 240) : config.advanceAddTorrentOptions[field.key] })),
      ],
      current: config ? safeDownloaderSummary(config, metadata.defaultDownloader?.id) : undefined,
      credentialsExcluded: true,
    };
  });
  handlers.set("ptpp.downloader_configs.test", async (input) => {
    const metadata = await read(); const downloaderId = requiredId(input); if (!downloaderMap(metadata)[downloaderId]) return { status: "not_found", downloaderId }; const result = await sendMessage("getDownloaderStatus", downloaderId); const item = record(result); return { downloaderId, status: item.success === true ? "ok" : "error", action: typeof item.action === "string" ? item.action : "status", error: typeof item.error === "string" ? redactMcpText(item.error, 240) : undefined };
  });
  handlers.set("ptpp.downloader_configs.save", async (raw, request) => {
    const value = record(raw);
    const downloaderId = requiredId(value);
    const metadata = await read();
    const current = downloaderMap(metadata)[downloaderId];
    const localRef = typeof value.localRef === "string" ? value.localRef : undefined;
    if (!current && !localRef) return { status: "not_found", downloaderId };
    const staged = localRef ? mcpLocalReferences.get<IDownloaderMetadata>(localRef, "downloader-config", downloaderId) : undefined;
    const base = staged ?? current;
    if (!base || base.id !== downloaderId || (current && current.type !== base.type)) throw new Error("Local reference does not match downloader");
    const definition = await loadMetadata(base.type);
    const change = value.patch === undefined ? { patch: {}, next: base } : patchDownloader(base, value.patch, definition);
    const next = validateDownloaderConfiguration(change.next, definition);
    const input = { downloaderId, ...(localRef ? { localRef } : {}), ...(value.patch !== undefined ? { patch: change.patch } : {}) };
    return guarded("ptpp.downloader_configs.save", input, request, current ? "保存下载服务器设置" : "创建下载服务器", [{ path: "downloader", before: current ? "已配置" : undefined, after: { name: redactMcpText(next.name, 160), type: next.type, fields: Object.keys(change.patch), privateDraft: Boolean(localRef) } }], async () => {
      const result = await executeConfigurationCommand("downloader_configs.save", { config: next }, sendMessage, { getDownloaderMetadata: loadMetadata });
      if (localRef) mcpLocalReferences.remove(localRef);
      return result;
    }, async () => confirmationFingerprint((await read()).downloaders?.[downloaderId] ?? null));
  });
  handlers.set("ptpp.downloader_configs.enabled", async (raw, request) => {
    const value = record(raw); const downloaderId = requiredId(value); if (typeof value.enabled !== "boolean") throw new Error("enabled is required"); const enabled = value.enabled as boolean; const metadata = await read(); const current = downloaderMap(metadata)[downloaderId]; if (!current) return { status: "not_found", downloaderId }; const input = { downloaderId, enabled }; return guarded("ptpp.downloader_configs.enabled", input, request, enabled ? "启用下载服务器" : "停用下载服务器", [{ path: "enabled", before: current.enabled === true, after: enabled }], async () => { const nextMetadata = structuredClone(metadata); nextMetadata.downloaders[downloaderId] = { ...current, enabled }; await save(nextMetadata); return { downloaderId, enabled }; });
  });
  handlers.set("ptpp.downloader_configs.delete", async (raw, request) => {
    const downloaderId = requiredId(raw); const metadata = await read(); const current = downloaderMap(metadata)[downloaderId]; if (!current) return { status: "not_found", downloaderId }; const references = profileCount(metadata, downloaderId); const input = { downloaderId }; return guarded("ptpp.downloader_configs.delete", input, request, "删除下载服务器并清理绑定", [{ path: "downloaderId", before: downloaderId, after: "删除" }, { path: "siteDownloadProfiles", before: references, after: 0 }], async () => { const nextMetadata = structuredClone(metadata); delete nextMetadata.downloaders[downloaderId]; if (nextMetadata.defaultDownloader?.id === downloaderId) nextMetadata.defaultDownloader = {}; for (const profile of Object.values(nextMetadata.siteDownloadProfiles ?? {})) { if (profile.byDownloader?.[downloaderId]) delete profile.byDownloader[downloaderId]; if (profile.defaultDownloaderId === downloaderId) delete profile.defaultDownloaderId; } await save(nextMetadata); return { downloaderId, removedProfiles: references }; });
  });
  handlers.set("ptpp.download_defaults.save", async (raw, request) => {
    const value = record(raw);
    const downloaderId = requiredId(value);
    const metadata = await read();
    const current = downloaderMap(metadata)[downloaderId];
    if (!current) return { status: "not_found", downloaderId };
    const localRef = typeof value.localRef === "string" ? value.localRef : undefined;
    const staged = localRef ? mcpLocalReferences.get<{ id: string; folder: string; tags: string }>(localRef, "default-downloader", downloaderId) : undefined;
    if (staged && staged.id !== downloaderId) throw new Error("Local reference does not match downloader");
    const previous = metadata.defaultDownloader;
    const input = { downloaderId, ...(localRef ? { localRef } : {}) };
    const diff = [{ path: "defaultDownloaderId", before: previous?.id, after: downloaderId }];
    if (staged) {
      diff.push({ path: "defaultDownloadPath", before: previous?.folder ? "已配置" : "未配置", after: staged.folder ? "已配置" : "未配置" });
      diff.push({ path: "defaultDownloadTags", before: previous?.tags ? "已配置" : "未配置", after: staged.tags ? "已配置" : "未配置" });
    }
    return guarded("ptpp.download_defaults.save", input, request, "保存默认下载目标", diff, async () => {
      if (localRef) {
        const result = await executeConfigurationCommand("download_defaults.save_local", { downloaderId, localRef }, sendMessage);
        return { downloaderId, ...result };
      }
      const nextMetadata = structuredClone(await read());
      nextMetadata.defaultDownloader = { id: downloaderId };
      await save(nextMetadata);
      return { downloaderId };
    }, async () => confirmationFingerprint((await read()).defaultDownloader ?? null));
  });
  return { descriptors, handlers };
}
