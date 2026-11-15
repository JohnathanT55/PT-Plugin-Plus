import type { ISiteMetadata, ISiteUserConfig } from "@ptd/site";

import type {
  IMcpCapabilityDescriptor,
  IMcpToolRequest,
  TMcpCapabilityName,
} from "@/shared/mcpBridge.ts";
import type {
  IDownloaderMetadata,
  IMetadataPiniaStorageSchema,
  ISiteDownloadProfile,
  ISiteDownloadTarget,
} from "@/shared/types.ts";
import { hasSiteDownloadDirectoryBinding, normalizeSiteDownloadTarget } from "@/shared/downloadTarget.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { confirmationFingerprint, McpConfirmationStore } from "./mcpConfirmation.ts";
import { mcpLocalReferences } from "./mcpLocalReferences.ts";
import { validateSiteConfiguration } from "@/shared/configurationValidation.ts";
import { executeConfigurationCommand } from "./mcpConfigurationService.ts";

type JsonObject = Record<string, unknown>;
type Change = { path: string; value: unknown };

interface SiteOptions {
  confirmationStore?: McpConfirmationStore;
  /** Injectable for isolated tests; the extension uses the bundled PTD definition loader. */
  getSiteMetadata?: (siteId: string) => Promise<ISiteMetadata>;
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const idSchema = { type: "string", minLength: 1, maxLength: 120 };
const pageSchema = {
  offset: { type: "integer", minimum: 0 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
};

const sitePatchSchema = {
  type: "object",
  properties: {
    isOffline: { type: "boolean" },
    allowSearch: { type: "boolean" },
    allowQueryUserInfo: { type: "boolean" },
    signInEnabled: { type: "boolean" },
    sortIndex: { type: "integer", minimum: 0, maximum: 100_000 },
    groups: { type: "array", items: { type: "string", minLength: 1, maxLength: 80 }, maxItems: 50 },
    timeout: { type: "integer", minimum: 0, maximum: 600_000 },
    downloadInterval: { type: "integer", minimum: 0, maximum: 86_400 },
    uploadSpeedLimit: { type: "number", minimum: 0, maximum: 1_024 },
    allowContentScript: { type: "boolean" },
    "merge.name": { type: "string", minLength: 1, maxLength: 160 },
    "merge.timezoneOffset": { type: "string", pattern: "^[+-][0-9]{4}$" },
  },
  additionalProperties: false,
};

const profileTargetPatchSchema = {
  type: "object",
  properties: {
    tags: { type: "array", items: { type: "string", minLength: 1, maxLength: 120 }, maxItems: 50 },
    defaultTag: { type: "string", maxLength: 120 },
    autoStart: { type: "boolean" },
  },
  additionalProperties: false,
};

function inputObject(input: unknown): JsonObject {
  return input && typeof input === "object" && !Array.isArray(input) ? input as JsonObject : {};
}

function stringValue(input: unknown, key: string): string {
  const value = inputObject(input)[key];
  return typeof value === "string" ? value.trim().slice(0, 160) : "";
}

function page(input: unknown): { offset: number; limit: number } {
  const value = inputObject(input);
  const offset = Number(value.offset);
  const limit = Number(value.limit);
  return {
    offset: Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0,
    limit: Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 50,
  };
}

function paginate<T>(items: T[], input: unknown) {
  const { offset, limit } = page(input);
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    offset,
    limit,
    ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}),
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function hasOwn(value: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function validateSitePatch(raw: unknown): Change[] {
  const patch = inputObject(raw);
  const allowed = new Set([
    "isOffline", "allowSearch", "allowQueryUserInfo", "signInEnabled", "sortIndex", "groups", "timeout",
    "downloadInterval", "uploadSpeedLimit", "allowContentScript", "merge.name", "merge.timezoneOffset",
  ]);
  const changes: Change[] = [];
  for (const [path, value] of Object.entries(patch)) {
    if (!allowed.has(path)) throw new Error(`不允许修改站点字段: ${path}`);
    if (["isOffline", "allowSearch", "allowQueryUserInfo", "signInEnabled", "allowContentScript"].includes(path) && typeof value !== "boolean") {
      throw new Error(`${path} 必须是布尔值`);
    }
    if (["sortIndex", "timeout", "downloadInterval"].includes(path) && (!Number.isInteger(value) || Number(value) < 0)) {
      throw new Error(`${path} 必须是非负整数`);
    }
    if (path === "sortIndex" && Number(value) > 100_000) throw new Error("sortIndex 超出范围");
    if (path === "timeout" && Number(value) > 600_000) throw new Error("timeout 超出范围");
    if (path === "downloadInterval" && Number(value) > 86_400) throw new Error("downloadInterval 超出范围");
    if (path === "uploadSpeedLimit" && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1_024)) throw new Error("uploadSpeedLimit 超出范围");
    if (path === "groups") {
      if (!Array.isArray(value) || value.length > 50 || value.some((item) => typeof item !== "string" || !item.trim() || item.length > 80)) throw new Error("groups 格式无效");
    }
    if (["merge.name", "merge.timezoneOffset"].includes(path) && typeof value !== "string") throw new Error(`${path} 必须是文本`);
    if (path === "merge.name" && (!String(value).trim() || String(value).length > 160)) throw new Error("merge.name 格式无效");
    if (path === "merge.timezoneOffset" && !/^[+-][0-9]{4}$/.test(String(value))) throw new Error("merge.timezoneOffset 格式无效");
    changes.push({ path, value });
  }
  if (!changes.length || changes.length > 30) throw new Error("patch 必须包含 1-30 个字段");
  return changes;
}

function getAt(value: unknown, path: string): unknown {
  return path.split(".").reduce((current, key) => current && typeof current === "object" ? (current as JsonObject)[key] : undefined, value);
}

function setAt(value: JsonObject, path: string, next: unknown): void {
  const parts = path.split(".");
  if (parts.length === 1) {
    value[path] = next;
    return;
  }
  const parent = parts.slice(0, -1).reduce((current, key) => {
    if (!current[key] || typeof current[key] !== "object" || Array.isArray(current[key])) current[key] = {};
    return current[key] as JsonObject;
  }, value);
  parent[parts.at(-1)!] = next;
}

function safeInputSetting(metadata: ISiteMetadata, config: ISiteUserConfig) {
  return (metadata.userInputSettingMeta ?? []).map((field) => ({
    name: field.name,
    label: typeof field.label === "string" ? field.label.slice(0, 160) : field.name,
    hint: typeof field.hint === "string" ? field.hint.slice(0, 240) : undefined,
    required: field.required === true,
    configured: Boolean(config.inputSetting?.[field.name]),
  }));
}

/** Build the same non-sensitive defaults as the settings page without importing
 * the browser-bound site message module into the standalone MCP tests. */
function withSiteDefaults(metadata: ISiteMetadata, stored: ISiteUserConfig | undefined): ISiteUserConfig {
  const config = clone(stored ?? {});
  config.sortIndex ??= 100;
  config.isOffline ??= metadata.isDead === true;
  config.allowSearch ??= !metadata.isDead && Boolean(metadata.search);
  config.allowQueryUserInfo ??= !metadata.isDead && Boolean(metadata.userInfo);
  // Sign-in is always an explicit user opt-in.  The site definition only
  // declares that a flow exists; it must never silently enable it in the MCP
  // projection (or diverge from the options-page defaults).
  if (metadata.signIn) config.signInEnabled ??= false;
  config.timeout ??= 30_000;
  config.groups ??= metadata.tags ?? [];
  config.downloadInterval ??= metadata.download?.interval ?? 0;
  config.uploadSpeedLimit ??= 0;
  config.allowContentScript ??= true;
  config.downloadLinkAppendix ??= "";
  config.merge ??= {};
  config.inputSetting ??= Object.fromEntries((metadata.userInputSettingMeta ?? []).map((field) => [field.name, ""]));
  return config;
}

function safeSiteConfig(siteId: string, metadata: ISiteMetadata, config: ISiteUserConfig): JsonObject {
  return {
    siteId,
    name: config.merge?.name ?? metadata.name ?? siteId,
    schema: metadata.schema,
    type: metadata.type,
    isDead: metadata.isDead === true,
    isOffline: config.isOffline === true,
    allowSearch: config.allowSearch !== false,
    allowQueryUserInfo: config.allowQueryUserInfo !== false,
    ...(metadata.signIn ? { signInEnabled: config.signInEnabled === true } : {}),
    sortIndex: config.sortIndex ?? 100,
    groups: Array.isArray(config.groups) ? config.groups.filter((item): item is string => typeof item === "string").slice(0, 50) : [],
    timeout: config.timeout ?? 30_000,
    downloadInterval: config.downloadInterval ?? 0,
    uploadSpeedLimit: config.uploadSpeedLimit ?? 0,
    allowContentScript: config.allowContentScript !== false,
    customUrlConfigured: Boolean(config.url),
    inputSettings: safeInputSetting(metadata, config),
    urlOptionCount: Array.isArray(metadata.urls) ? metadata.urls.length : 0,
    legacyUrlOptionCount: Array.isArray(metadata.legacyUrls) ? metadata.legacyUrls.length : 0,
    ...(config.merge?.timezoneOffset ? { timezoneOffset: config.merge.timezoneOffset } : {}),
  };
}

function safeCatalogItem(siteId: string, metadata: ISiteMetadata, config: ISiteUserConfig): JsonObject {
  return {
    siteId,
    name: config.merge?.name ?? metadata.name ?? siteId,
    schema: metadata.schema,
    type: metadata.type,
    isDead: metadata.isDead === true,
    isOffline: config.isOffline === true,
    allowSearch: config.allowSearch !== false,
    allowQueryUserInfo: config.allowQueryUserInfo !== false,
    hasSignIn: Boolean(metadata.signIn),
    signInEnabled: metadata.signIn ? config.signInEnabled === true : undefined,
    groups: Array.isArray(config.groups) ? config.groups.filter((item): item is string => typeof item === "string").slice(0, 50) : [],
  };
}

function safeTarget(downloaderId: string, target: ISiteDownloadTarget | undefined): JsonObject {
  const normalized = normalizeSiteDownloadTarget(target);
  return {
    downloaderId,
    directoryCount: normalized.directories.length,
    directoriesConfigured: normalized.directories.length > 0,
    tags: normalized.tags.slice(0, 50),
    defaultTag: normalized.defaultTag,
    autoStart: normalized.autoStart,
    // Directory values are intentionally not returned across MCP.
  };
}

function safeProfile(profile: ISiteDownloadProfile | undefined, siteId: string): JsonObject {
  const byDownloader = profile?.byDownloader ?? {};
  return {
    siteId,
    defaultDownloaderId: profile?.defaultDownloaderId,
    bindings: Object.entries(byDownloader).map(([downloaderId, target]) => safeTarget(downloaderId, target)),
    credentialsExcluded: true,
    directoriesExcluded: true,
  };
}

function siteExists(metadata: IMetadataPiniaStorageSchema, siteId: string): boolean {
  return Boolean(siteId && metadata.sites && Object.prototype.hasOwnProperty.call(metadata.sites, siteId));
}

function profileInput(raw: unknown): { siteId: string; downloaderId: string; target: JsonObject; defaultDownloaderId?: string; clearDefault?: boolean } {
  const value = inputObject(raw);
  const siteId = stringValue(value, "siteId");
  const downloaderId = stringValue(value, "downloaderId");
  if (!siteId || !downloaderId) throw new Error("siteId 和 downloaderId 为必填项");
  const target = inputObject(value.target);
  const unsupported = ["directories", "defaultDirectory"].filter((key) => hasOwn(target, key));
  if (unsupported.length) throw new Error("目录字段只能在 PTPP 页面本地编辑；MCP 不接收本地路径");
  const output: { siteId: string; downloaderId: string; target: JsonObject; defaultDownloaderId?: string; clearDefault?: boolean } = { siteId, downloaderId, target };
  if (typeof value.defaultDownloaderId === "string") output.defaultDownloaderId = value.defaultDownloaderId.trim();
  if (value.defaultDownloaderId === null) output.clearDefault = true;
  if (hasOwn(target, "tags") && (!Array.isArray(target.tags) || target.tags.length > 50 || target.tags.some((item) => typeof item !== "string" || item.length > 120 || !item.trim()))) throw new Error("target.tags 格式无效");
  if (hasOwn(target, "defaultTag") && (typeof target.defaultTag !== "string" || target.defaultTag.length > 120)) throw new Error("target.defaultTag 格式无效");
  if (hasOwn(target, "autoStart") && typeof target.autoStart !== "boolean") throw new Error("target.autoStart 必须是布尔值");
  for (const key of Object.keys(target)) if (!["tags", "defaultTag", "autoStart"].includes(key)) throw new Error(`不允许修改下载绑定字段: ${key}`);
  return output;
}

export function createMcpSiteCapabilities(sendMessage: TMcpMessage, options: SiteOptions = {}): IMcpBusinessRegistry {
  const confirmations = options.confirmationStore ?? new McpConfirmationStore();
  const loadSiteMetadata = options.getSiteMetadata ?? (async (siteId: string) => (await import("@ptd/site")).getDefinedSiteMetadata(siteId));
  const descriptors: IMcpCapabilityDescriptor[] = [
    { id: "ptpp.site_catalog.list", version: 1, kind: "query", sensitivity: "private", description: "读取已添加站点的安全目录摘要，不返回站点地址、Cookie 或输入凭据。", confirmation: "none", inputSchema: objectSchema({ ...pageSchema, query: { type: "string", maxLength: 120 }, includeOffline: { type: "boolean" } }), outputSchema: { type: "object" }, maxResultBytes: 65_536 },
    { id: "ptpp.site_configs.form", version: 1, kind: "query", sensitivity: "private", description: "读取站点设置表单的字段、当前非敏感值和输入凭据配置状态；不会返回地址或凭据。", confirmation: "none", inputSchema: objectSchema({ siteId: idSchema }, ["siteId"]), outputSchema: { type: "object" }, maxResultBytes: 65_536 },
    { id: "ptpp.site_configs.save", version: 1, kind: "action", sensitivity: "private", description: "保存站点动态设置和搜索入口；地址及认证输入使用页面暂存的 localRef，不回显原值。", confirmation: "required", inputSchema: objectSchema({ siteId: idSchema, patch: sitePatchSchema, localRef: idSchema, presetUrlIndex: { type: "integer", minimum: 0 }, searchEntries: { type: "object", additionalProperties: { type: "boolean" } } }, ["siteId"]), outputSchema: { type: "object" }, maxResultBytes: 65_536 },
    { id: "ptpp.site_configs.delete", version: 1, kind: "action", sensitivity: "private", description: "删除站点配置及其下载目录绑定；必须明确确认。", confirmation: "required", inputSchema: objectSchema({ siteId: idSchema }, ["siteId"]), outputSchema: { type: "object" }, maxResultBytes: 65_536 },
    { id: "ptpp.site_download_profiles.get", version: 1, kind: "query", sensitivity: "private", description: "读取站点下载绑定摘要；返回下载器和标签信息，但不返回本地目录。", confirmation: "none", inputSchema: objectSchema({ siteId: idSchema, ...pageSchema }), outputSchema: { type: "object" }, maxResultBytes: 65_536 },
    { id: "ptpp.site_download_profiles.save", version: 1, kind: "action", sensitivity: "private", description: "保存站点下载绑定；本地目录通过 PTPP 页面暂存的 localRef 读取，不经 MCP 暴露。", confirmation: "required", inputSchema: objectSchema({ siteId: idSchema, downloaderId: idSchema, target: profileTargetPatchSchema, defaultDownloaderId: { type: ["string", "null"] }, localRef: idSchema }, ["siteId"]), outputSchema: { type: "object" }, maxResultBytes: 65_536 },
    { id: "ptpp.site_download_profiles.delete", version: 1, kind: "action", sensitivity: "private", description: "删除站点的一个下载器绑定或整个站点下载绑定；省略 downloaderId 表示清除该站点全部绑定，必须明确确认。", confirmation: "required", inputSchema: objectSchema({ siteId: idSchema, downloaderId: idSchema }, ["siteId"]), outputSchema: { type: "object" }, maxResultBytes: 65_536 },
  ];
  const handlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
  const read = async () => structuredClone(await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const save = async (metadata: IMetadataPiniaStorageSchema) => await sendMessage("setExtStorage", { key: "metadata", value: metadata });
  const revisions = new Map<string, string>();
  const guarded = async (capability: TMcpCapabilityName, input: JsonObject, request: IMcpToolRequest | undefined, summary: string, diff: unknown, run: () => Promise<unknown>, revision?: () => Promise<string>) => {
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? confirmations.consume(token, capability, input) : undefined;
    if (!approved) {
      const pending = confirmations.create(capability, input, summary, diff);
      if (revision) revisions.set(pending.confirmationId, await revision());
      return { status: "confirmation_required", confirmationId: pending.confirmationId, summary: pending.summary, diff: pending.diff, expiresAt: pending.expiresAt, requiresConfirmation: true };
    }
    if (revision) {
      const expected = revisions.get(approved.confirmationId);
      revisions.delete(approved.confirmationId);
      if (expected !== await revision()) return { status: "conflict", capability, error: "站点配置在确认期间发生变化，请重新确认" };
    }
    try {
      return { status: "executed", capability, result: await run() };
    } catch (error) {
      return { status: "failed", capability, error: error instanceof Error ? error.message.slice(0, 240) : "操作失败" };
    }
  };

  handlers.set("ptpp.site_catalog.list", async (input) => {
    const metadata = await read();
    const query = stringValue(input, "query").toLocaleLowerCase();
    const includeOffline = inputObject(input).includeOffline === true;
    const items: JsonObject[] = [];
    for (const [siteId, config] of Object.entries(metadata.sites ?? {})) {
      try {
        const definition = await loadSiteMetadata(siteId);
        const item = safeCatalogItem(siteId, definition, config);
        if (!includeOffline && (item.isOffline === true || item.isDead === true)) continue;
        if (query && !`${item.siteId} ${item.name} ${item.schema}`.toLocaleLowerCase().includes(query)) continue;
        items.push(item);
      } catch {
        // An obsolete site definition should not make the whole catalog fail.
        items.push({ siteId, name: config.merge?.name ?? siteId, definitionAvailable: false, isOffline: config.isOffline === true });
      }
    }
    return paginate(items, input);
  });

  handlers.set("ptpp.site_configs.form", async (input) => {
    const siteId = stringValue(input, "siteId");
    const metadata = await read();
    const definition = await loadSiteMetadata(siteId);
    const config = withSiteDefaults(definition, metadata.sites[siteId]);
    return {
      status: "ok",
      mode: siteExists(metadata, siteId) ? "edit" : "create",
      createSupported: true,
      siteId,
      current: safeSiteConfig(siteId, definition, config),
      fields: [
        ...Object.entries(sitePatchSchema.properties as Record<string, unknown>).map(([path, schema]) => ({ path, writable: true, schema })),
        ...(definition.userInputSettingMeta ?? []).map((field) => ({ path: `inputSetting.${field.name}`, label: field.label, required: field.required, writable: false, sensitive: true, writeHint: "使用页面暂存的 localRef", schema: { type: "string" } })),
      ],
      localReferenceKind: "site-config",
      presetUrls: (definition.urls ?? []).map((_, index) => ({ index, selected: config.url === definition.urls[index] })),
      searchEntries: Object.entries(definition.searchEntry ?? {}).map(([key, entry]) => ({ key, name: entry.name ?? key, enabled: config.merge?.searchEntry?.[key]?.enabled ?? entry.enabled ?? true })),
      sensitiveFields: ["url", "inputSetting", "cookies"],
      semantics: { credentialsExcluded: true, siteAddressExcluded: true, downloadProfileSeparate: true },
    };
  });

  handlers.set("ptpp.site_configs.save", async (raw, request) => {
    const value = inputObject(raw);
    const siteId = stringValue(value, "siteId");
    const changes = value.patch === undefined ? [] : validateSitePatch(value.patch);
    const metadata = await read();
    const definition = await loadSiteMetadata(siteId);
    const localRef = typeof value.localRef === "string" ? value.localRef : undefined;
    const staged = localRef ? mcpLocalReferences.get<ISiteUserConfig>(localRef, "site-config", siteId) : undefined;
    if (!siteExists(metadata, siteId) && !localRef && value.presetUrlIndex === undefined) return { status: "not_found", siteId };
    const current = withSiteDefaults(definition, metadata.sites?.[siteId]);
    const base = staged ? withSiteDefaults(definition, staged) : current;
    if (value.presetUrlIndex !== undefined) {
      if (!Number.isInteger(value.presetUrlIndex) || !definition.urls[Number(value.presetUrlIndex)]) throw new Error("Invalid preset site address index");
      changes.push({ path: "url", value: definition.urls[Number(value.presetUrlIndex)] });
    }
    if (value.searchEntries !== undefined) {
      const entries = inputObject(value.searchEntries);
      for (const [key, enabled] of Object.entries(entries)) {
        if (!Object.hasOwn(definition.searchEntry ?? {}, key) || typeof enabled !== "boolean" || /__proto__|prototype|constructor/.test(key)) throw new Error("Invalid search entry selection");
        changes.push({ path: `merge.searchEntry.${key}.enabled`, value: enabled });
      }
    }
    const next = clone(base) as JsonObject;
    const diff = changes.flatMap(({ path, value: nextValue }) => {
      const before = getAt(current, path);
      if (JSON.stringify(before) === JSON.stringify(nextValue)) return [];
      setAt(next, path, clone(nextValue));
      return [{ path, before: path === "url" ? "[已配置]" : before, after: path === "url" ? "[选择预设地址]" : nextValue }];
    });
    if (localRef) diff.push({ path: "localRef", before: "页面本地配置", after: "使用已校验暂存草稿" });
    if (!diff.length) return { status: "no_change", siteId, current: safeSiteConfig(siteId, definition, current) };
    const validated = validateSiteConfiguration(next, definition);
    const executionInput = { siteId, ...(value.patch !== undefined ? { patch: value.patch } : {}), ...(localRef ? { localRef } : {}), ...(value.presetUrlIndex !== undefined ? { presetUrlIndex: value.presetUrlIndex } : {}), ...(value.searchEntries !== undefined ? { searchEntries: value.searchEntries } : {}) };
    return await guarded("ptpp.site_configs.save", executionInput, request, "保存站点设置", diff, async () => {
      await executeConfigurationCommand("site_configs.save", { siteId, config: validated }, sendMessage, { getSiteMetadata: loadSiteMetadata });
      if (localRef) mcpLocalReferences.remove(localRef);
      return { siteId, changed: diff.map((item) => item.path), current: safeSiteConfig(siteId, definition, validated) };
    }, async () => confirmationFingerprint((await read()).sites?.[siteId] ?? null));
  });

  handlers.set("ptpp.site_configs.delete", async (raw, request) => {
    const siteId = stringValue(raw, "siteId");
    const metadata = await read();
    const current = metadata.sites?.[siteId];
    if (!current) return { status: "not_found", siteId };
    const profileCount = Object.keys(metadata.siteDownloadProfiles?.[siteId]?.byDownloader ?? {}).length;
    const input = { siteId };
    return await guarded(
      "ptpp.site_configs.delete",
      input,
      request,
      "删除站点配置并清理下载绑定",
      [{ path: "site", before: "已配置", after: "删除" }, { path: "downloadBindings", before: profileCount, after: 0 }],
      async () => {
        await executeConfigurationCommand("site_configs.delete", { siteId }, sendMessage, { getSiteMetadata: loadSiteMetadata });
        return { siteId, removedDownloadBindings: profileCount };
      },
      async () => {
        const latest = await read();
        return confirmationFingerprint({ site: latest.sites?.[siteId] ?? null, profile: latest.siteDownloadProfiles?.[siteId] ?? null });
      },
    );
  });

  handlers.set("ptpp.site_download_profiles.get", async (input) => {
    const metadata = await read();
    const siteId = stringValue(input, "siteId");
    const ids = siteId ? [siteId] : Object.keys(metadata.sites ?? {});
    const items = ids.filter((id) => siteExists(metadata, id)).map((id) => safeProfile(metadata.siteDownloadProfiles?.[id], id));
    return siteId ? (items[0] ?? { status: "not_found", siteId }) : paginate(items, input);
  });

  handlers.set("ptpp.site_download_profiles.save", async (raw, request) => {
    const value = inputObject(raw);
    const localRef = typeof value.localRef === "string" ? value.localRef : undefined;
    if (localRef) {
      const siteId = stringValue(value, "siteId");
      const metadata = await read();
      if (!siteExists(metadata, siteId)) return { status: "not_found", siteId };
      const staged = mcpLocalReferences.get<ISiteDownloadProfile>(localRef, "site-download-profile", siteId);
      if (staged.siteId !== siteId) throw new Error("Local reference does not match site");
      const current = metadata.siteDownloadProfiles?.[siteId] ?? { siteId, byDownloader: {} };
      const stagedTargets = Object.entries(staged.byDownloader ?? {}).filter(([downloaderId]) => Boolean(metadata.downloaders?.[downloaderId]));
      const diff = [{ path: "downloadBindings", before: Object.keys(current.byDownloader ?? {}).length, after: stagedTargets.length }];
      const input = { siteId, localRef };
      return await guarded("ptpp.site_download_profiles.save", input, request, "保存站点下载绑定", diff, async () => {
        const result = await executeConfigurationCommand("site_download_profiles.save_local", { siteId, localRef }, sendMessage);
        const latest = await read();
        return { ...result, profile: safeProfile(latest.siteDownloadProfiles?.[siteId], siteId) };
      }, async () => confirmationFingerprint((await read()).siteDownloadProfiles?.[siteId] ?? null));
    }
    const parsed = profileInput(raw);
    const metadata = await read();
    if (!siteExists(metadata, parsed.siteId)) return { status: "not_found", siteId: parsed.siteId };
    const downloader = metadata.downloaders?.[parsed.downloaderId] as IDownloaderMetadata | undefined;
    if (!downloader) return { status: "not_found", downloaderId: parsed.downloaderId };
    const current = metadata.siteDownloadProfiles?.[parsed.siteId] ?? { siteId: parsed.siteId, byDownloader: {} };
    const existing = current.byDownloader?.[parsed.downloaderId] ?? { directories: [], tags: [] };
    const nextTarget = normalizeSiteDownloadTarget({ ...existing, ...(parsed.target as unknown as ISiteDownloadTarget) });
    const nextDefault = parsed.clearDefault ? undefined : (parsed.defaultDownloaderId ?? current.defaultDownloaderId);
    if (nextDefault && !metadata.downloaders?.[nextDefault]) return { status: "not_found", downloaderId: nextDefault };
    if (nextDefault && nextDefault === parsed.downloaderId && !hasSiteDownloadDirectoryBinding(nextTarget)) return { status: "invalid", message: "默认站点下载器必须已有站点目录绑定" };
    const input = { siteId: parsed.siteId, downloaderId: parsed.downloaderId, target: parsed.target, ...(parsed.clearDefault ? { defaultDownloaderId: null } : parsed.defaultDownloaderId ? { defaultDownloaderId: parsed.defaultDownloaderId } : {}) };
    const diff = Object.entries(parsed.target).map(([path, after]) => ({ path: `target.${path}`, before: (existing as unknown as JsonObject)[path], after }));
    if (parsed.defaultDownloaderId || parsed.clearDefault) diff.push({ path: "defaultDownloaderId", before: current.defaultDownloaderId, after: nextDefault ?? undefined });
    return await guarded("ptpp.site_download_profiles.save", input, request, "保存站点下载绑定", diff, async () => {
      const latest = await read();
      latest.siteDownloadProfiles ??= {};
      const profile = latest.siteDownloadProfiles[parsed.siteId] ?? { siteId: parsed.siteId, byDownloader: {} };
      const latestTarget = profile.byDownloader?.[parsed.downloaderId] ?? { directories: [], tags: [] };
      const mergedTarget = normalizeSiteDownloadTarget({ ...latestTarget, ...(parsed.target as unknown as ISiteDownloadTarget) });
      if (mergedTarget.directories.length || mergedTarget.tags.length || mergedTarget.autoStart !== undefined) {
        profile.byDownloader[parsed.downloaderId] = mergedTarget;
      } else {
        delete profile.byDownloader[parsed.downloaderId];
      }
      const selectedDefault = parsed.clearDefault ? undefined : (parsed.defaultDownloaderId ?? profile.defaultDownloaderId);
      if (selectedDefault && hasSiteDownloadDirectoryBinding(profile.byDownloader[selectedDefault])) profile.defaultDownloaderId = selectedDefault;
      else delete profile.defaultDownloaderId;
      if (Object.keys(profile.byDownloader).length) latest.siteDownloadProfiles[parsed.siteId] = profile;
      else delete latest.siteDownloadProfiles[parsed.siteId];
      await save(latest);
      return { siteId: parsed.siteId, downloaderId: parsed.downloaderId, profile: safeProfile(latest.siteDownloadProfiles[parsed.siteId], parsed.siteId) };
    });
  });

  handlers.set("ptpp.site_download_profiles.delete", async (raw, request) => {
    const value = inputObject(raw);
    const siteId = stringValue(value, "siteId");
    const downloaderId = stringValue(value, "downloaderId");
    const metadata = await read();
    if (!siteExists(metadata, siteId)) return { status: "not_found", siteId };
    const profile = metadata.siteDownloadProfiles?.[siteId];
    if (!profile) return { status: "not_found", siteId, downloaderId: downloaderId || undefined };
    if (downloaderId && !profile.byDownloader?.[downloaderId]) return { status: "not_found", siteId, downloaderId };
    const input = { siteId, ...(downloaderId ? { downloaderId } : {}) };
    return await guarded("ptpp.site_download_profiles.delete", input, request, downloaderId ? "删除站点下载器绑定" : "清除站点全部下载绑定", [{ path: downloaderId ? `byDownloader.${downloaderId}` : "siteDownloadProfiles", before: "已配置", after: "删除" }], async () => {
      const latest = await read();
      const current = latest.siteDownloadProfiles?.[siteId];
      if (!current) return { siteId, status: "not_found" };
      if (downloaderId) {
        delete current.byDownloader[downloaderId];
        if (current.defaultDownloaderId === downloaderId) delete current.defaultDownloaderId;
      } else {
        delete latest.siteDownloadProfiles[siteId];
      }
      if (downloaderId && !Object.keys(current.byDownloader).length) delete latest.siteDownloadProfiles[siteId];
      await save(latest);
      return { siteId, downloaderId: downloaderId || undefined, removed: true };
    });
  });
  return { descriptors, handlers };
}
