import type { IBackupData, IBackupMetadata } from "@ptd/backupServer";
import type { IBackupServerMetadata, IRestoreOptions, TBackupFields, IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import { BackupFields } from "@/shared/types.ts";
import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { McpConfirmationStore } from "./mcpConfirmation.ts";
import { projectBackupFile } from "./mcpBackupProjection.ts";
import { redactMcpText } from "@/shared/mcpRedaction.ts";
import { availableBackupFields, type IBackupRestoreProgress } from "@/shared/backupRestore.ts";
import type { IParsedPtppBackup } from "@/shared/ptppBackup.ts";
import { backupRecord as record, backupSensitiveKey, backupServerRevision, validateBackupPatch, type JsonObject } from "./mcpBackupService.ts";
import { mcpLocalReferences, type McpLocalReferenceStore } from "./mcpLocalReferences.ts";

interface Options {
  confirmationStore: McpConfirmationStore;
  getMetadata?: (type: string) => Promise<IBackupMetadata<any>>;
  serverTypes?: string[];
  testServer?: (server: IBackupServerMetadata) => Promise<boolean>;
  restoreBackup?: (data: IBackupData, options: IRestoreOptions, progress: (state: IBackupRestoreProgress) => void) => Promise<boolean>;
  references?: McpLocalReferenceStore;
  now?: () => number;
}

const id = { type: "string", minLength: 1, maxLength: 240 };
const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false });
const fieldsSchema = { type: "array", items: { enum: [...BackupFields] }, minItems: 1, maxItems: BackupFields.length };
const retentionSchema = objectSchema({
  enabled: { type: "boolean" }, strategy: { enum: ["age", "count"] },
  maxAgeDays: { type: "integer", minimum: 1, maximum: 36500 }, keepLatest: { type: "integer", minimum: 1, maximum: 10000 }, minKeep: { type: "integer", minimum: 1, maximum: 10000 },
  tiered: objectSchema({ enabled: { type: "boolean" }, recentCount: { type: "integer", minimum: 0, maximum: 10000 }, weeklyCount: { type: "integer", minimum: 0, maximum: 10000 }, monthlyCount: { type: "integer", minimum: 0, maximum: 10000 }, timeZone: { type: "string", maxLength: 80 } }),
});
const patchSchema = objectSchema({ name: { type: "string", minLength: 1, maxLength: 160 }, enabled: { type: "boolean" }, backupFields: fieldsSchema, backupInterval: { type: "number", minimum: 0, maximum: 48 }, retentionPolicy: retentionSchema, config: { type: "object", description: "仅接受当前备份类型声明的非敏感动态字段；凭据请通过页面本地 configRef 提供。" } });
const failureStatuses = new Set(["failed", "error", "partial_failure", "not_found", "conflict", "expired", "invalid", "interrupted"]);
const outcome = (result: unknown): string => {
  if (result === false || result == null) return "failed";
  const status = record(result).status;
  return typeof status === "string" && (failureStatuses.has(status) || ["queued", "no_change"].includes(status)) ? status : "executed";
};
const stringValue = (input: unknown, key: string): string => {
  const value = record(input)[key];
  if (typeof value !== "string" || !value.trim() || value.length > 240) throw new Error(`${key} is required and must fit 240 characters`);
  return value.trim();
};
function selectedFields(value: unknown, available: readonly TBackupFields[]): TBackupFields[] {
  if (!Array.isArray(value) || !value.length || value.length > BackupFields.length || value.some((field) => typeof field !== "string" || !available.includes(field as TBackupFields))) throw new Error("Select only available backup fields");
  return [...new Set(value)] as TBackupFields[];
}
function safeServer(server: IBackupServerMetadata | undefined) {
  if (!server) return undefined;
  return { id: server.id, type: server.type, name: redactMcpText(server.name, 160), enabled: server.enabled === true, backupFields: server.backupFields, backupInterval: server.backupInterval ?? 0, retentionPolicy: server.retentionPolicy };
}
interface PreparedRestore { ref: string; legacy: boolean; ownedRef: boolean; expiresAt: number; fields: TBackupFields[] }
interface RestoreJob {
  status: "running" | "completed" | "failed" | "partial_failure" | "interrupted";
  createdAt: number; updatedAt: number; expiresAt: number;
  fields: TBackupFields[]; completedFields: TBackupFields[]; currentField?: TBackupFields;
  phase: "queued" | IBackupRestoreProgress["phase"] | "legacy-import";
  error?: string; warningCount?: number;
}

export function createMcpBackupCapabilities(send: TMcpMessage, options: Options): IMcpBusinessRegistry {
  const references = options.references ?? mcpLocalReferences;
  const now = options.now ?? Date.now;
  const prepared = new Map<string, PreparedRestore>();
  const jobs = new Map<string, RestoreJob>();
  const read = async () => structuredClone(await send("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const definition = async (type: string) => options.getMetadata ? options.getMetadata(type) : (await import("@ptd/backupServer")).getBackupServerMetaData(type);
  const prune = () => {
    for (const [token, item] of prepared) if (item.expiresAt <= now()) { if (item.ownedRef) references.remove(item.ref); prepared.delete(token); }
    for (const [token, job] of jobs) if (job.expiresAt <= now() && job.status !== "running") jobs.delete(token);
    for (const job of jobs.values()) if (job.status === "running" && job.createdAt + 30 * 60_000 <= now()) { job.status = "interrupted"; job.error = "Restore did not finish; inspect completed fields before retrying"; job.updatedAt = now(); }
  };
  const definitions: Array<[string, "query" | "action", string, ReturnType<typeof objectSchema>]> = [
    ["ptpp.backup_servers.form", "query", "读取备份类型动态表单；敏感值仅返回是否已配置，页面本地输入可暂存为 configRef。", objectSchema({ backupServerId: id, type: id })],
    ["ptpp.backup_servers.save", "action", "确认保存备份表单；支持现有非敏感字段及页面本地配置引用，新建由 configRef 提供。", objectSchema({ backupServerId: id, patch: patchSchema, configRef: id, expectedRevision: id }, ["backupServerId"])],
    ["ptpp.backup_servers.test", "query", "测试已保存或页面暂存的备份配置，测试不保存。", objectSchema({ backupServerId: id, configRef: id }, ["backupServerId"])],
    ["ptpp.backup_servers.enabled", "action", "启用/停用自动备份；停用时取消重试。", objectSchema({ backupServerId: id, enabled: { type: "boolean" }, expectedRevision: id }, ["backupServerId", "enabled"])],
    ["ptpp.backup_servers.delete", "action", "删除备份配置并清理重试和自动上传引用，不删除远程文件。", objectSchema({ backupServerId: id, expectedRevision: id }, ["backupServerId"])],
    ["ptpp.backup_retention.save", "action", "确认保存备份保留策略，保留命名空间与验证密钥。", objectSchema({ backupServerId: id, retentionPolicy: retentionSchema, expectedRevision: id }, ["backupServerId", "retentionPolicy"])],
    ["ptpp.backups.restore_prepare", "query", "准备远程 fileKey 或本地已解密 fileRef 的恢复预览；只返回字段与计数。加密远端文件可使用页面暂存 secretRef。", objectSchema({ backupServerId: id, fileKey: id, fileRef: id, secretRef: id })],
    ["ptpp.backups.restore", "action", "确认恢复预览中选定的数据域，返回恢复任务；用户历史可保留或覆盖，Cookie 可延期。", objectSchema({ restoreToken: id, fields: fieldsSchema, expandCookieMinutes: { type: "integer", minimum: -1, maximum: 525600 }, keepExistUserInfo: { type: "boolean" } }, ["restoreToken"])],
    ["ptpp.backups.restore_status", "query", "读取实际已完成的数据域和当前恢复阶段；失败时保留已完成字段，不宣称原子回滚。", objectSchema({ restoreJobId: id }, ["restoreJobId"])],
    ["ptpp.backups.export", "action", "确认将选定字段导出为本地 ZIP，使用当前浏览器加密设置；返回安全导出收据，不返回文件内容。", objectSchema({ fields: fieldsSchema }, ["fields"])],
  ];
  const descriptors = definitions.map(([name, kind, description, inputSchema]) => ({ id: name as TMcpCapabilityName, version: 1, kind, sensitivity: "private", description, confirmation: kind === "action" ? "required" : "none", inputSchema, outputSchema: { type: "object" }, maxResultBytes: 65_536 })) as IMcpCapabilityDescriptor[];
  const handlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
  const register = (name: string, handler: (input: unknown, request?: IMcpToolRequest) => Promise<unknown>) => handlers.set(name as TMcpCapabilityName, handler);
  const guarded = async (name: string, input: JsonObject, request: IMcpToolRequest | undefined, summary: string, diff: unknown[], revision: string | undefined, run: (approvedRevision?: string) => Promise<unknown>) => {
    const capability = name as TMcpCapabilityName;
    const token = request?.confirmationToken;
    const approved = token ? options.confirmationStore.consume(token, capability, input) : undefined;
    if (token && !approved) return { status: "invalid", error: "Confirmation expired, changed or already used; prepare the operation again" };
    if (!approved) {
      const pending = options.confirmationStore.create(capability, input, summary, [...diff, ...(revision !== undefined ? [{ path: "revision", before: revision, after: "unchanged until execution" }] : [])]);
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, requiresConfirmation: true };
    }
    const approvedRevision = Array.isArray(approved.diff) ? approved.diff.find((item) => record(item).path === "revision")?.before : undefined;
    if (revision !== undefined && approvedRevision !== revision) return { status: "conflict", requiresConfirmation: true, error: "Backup configuration changed after preview" };
    try { const result = await run(typeof approvedRevision === "string" ? approvedRevision : undefined); return { status: outcome(result), capability, result }; }
    catch (error) { return { status: "failed", capability, error: redactMcpText(error instanceof Error ? error.message : "Operation failed", 240) }; }
  };
  const configForRef = (ref: string, targetId: string) => references.get<IBackupServerMetadata>(ref, "backup-server", targetId);

  register("ptpp.backup_servers.form", async (raw) => {
    const value = record(raw); const metadata = await read();
    const backupServerId = typeof value.backupServerId === "string" ? stringValue(value, "backupServerId") : undefined;
    const server = backupServerId ? metadata.backupServers?.[backupServerId] : undefined;
    if (backupServerId && !server) return { status: "not_found", backupServerId };
    const type = server?.type ?? (typeof value.type === "string" ? value.type : "WebDAV");
    if (!(options.serverTypes ?? ["WebDAV"]).includes(type)) return { status: "invalid", error: "Unsupported backup type" };
    const meta = await definition(type);
    const dynamicFields = meta.requiredField.map((field) => {
      const key = String(field.key); const sensitive = backupSensitiveKey.test(key);
      return { path: `config.${key}`, label: field.name ?? key, schema: { type: field.type === "boolean" ? "boolean" : "string", ...(field.type !== "boolean" ? { maxLength: 16384 } : {}) }, sensitive, writable: true, inputVia: sensitive ? "configRef" : "patch", configured: Boolean(server?.config?.[key]), ...(!sensitive && server?.config?.[key] !== undefined ? { current: server.config[key] } : {}) };
    });
    return { status: "ready", mode: server ? "edit" : "create", type, availableTypes: options.serverTypes ?? ["WebDAV"], backupServerId, revision: await backupServerRevision(server), server: safeServer(server), fields: [...Object.entries(patchSchema.properties).filter(([key]) => key !== "config").map(([path, schema]) => ({ path, schema, writable: true })), ...dynamicFields], credentialsExcluded: true };
  });

  async function saveServer(raw: unknown, request: IMcpToolRequest | undefined, capability: string, patchOverride?: JsonObject) {
    const value = record(raw); const backupServerId = stringValue(value, "backupServerId"); const current = (await read()).backupServers?.[backupServerId];
    const configRef = value.configRef === undefined ? undefined : stringValue(value, "configRef");
    if (value.server !== undefined && !configRef) throw new Error("Backup server credentials must be supplied through configRef");
    const staged = configRef ? configForRef(configRef, backupServerId) : undefined;
    if (staged && staged.id !== backupServerId) throw new Error("Configuration reference target mismatch");
    if (!current && !staged) return { status: "not_found", backupServerId };
    if (current && staged && staged.type !== current.type) throw new Error("Backup type cannot change");
    const type = current?.type ?? staged!.type; const meta = await definition(type);
    const patch = patchOverride ?? (value.patch === undefined ? undefined : validateBackupPatch(value.patch, meta));
    if (!patch && !staged) throw new Error("patch or configRef is required");
    const revision = await backupServerRevision(current);
    if (value.expectedRevision !== undefined && value.expectedRevision !== revision) return { status: "conflict", backupServerId };
    const input: JsonObject = { backupServerId, ...(patch ? { patch } : {}), ...(configRef ? { configRef } : {}), ...(value.expectedRevision ? { expectedRevision: value.expectedRevision } : {}) };
    return guarded(capability, input, request, "保存备份服务器设置", [{ path: "fields", after: [...Object.keys(patch ?? {}), ...(staged ? ["page-local configuration"] : [])] }], revision, async (approvedRevision) => {
      const source = configRef ? configForRef(configRef, backupServerId) : undefined;
      // The staged value is immutable and never copied into a confirmation or MCP response.
      const merged = source && patch ? { ...source, ...patch, config: { ...source.config, ...record(patch.config) } } : source;
      const result = await send("executePtpCommand", { command: "backup_servers.save", input: { backupServerId, expectedRevision: approvedRevision, ...(merged ? { server: merged } : { patch }) }, source: "mcp" });
      if (outcome(result) === "executed" && configRef) references.remove(configRef);
      return result;
    });
  }
  register("ptpp.backup_servers.save", (raw, request) => saveServer(raw, request, "ptpp.backup_servers.save"));
  register("ptpp.backup_servers.enabled", async (raw, request) => {
    const value = record(raw); if (typeof value.enabled !== "boolean") throw new Error("enabled must be boolean");
    return saveServer(raw, request, "ptpp.backup_servers.enabled", { enabled: value.enabled });
  });
  register("ptpp.backup_retention.save", async (raw, request) => {
    const value = record(raw); const backupServerId = stringValue(value, "backupServerId"); const current = (await read()).backupServers?.[backupServerId];
    if (!current) return { status: "not_found", backupServerId };
    const patch = validateBackupPatch({ retentionPolicy: value.retentionPolicy }, await definition(current.type));
    return saveServer(raw, request, "ptpp.backup_retention.save", patch);
  });
  register("ptpp.backup_servers.delete", async (raw, request) => {
    const value = record(raw); const backupServerId = stringValue(value, "backupServerId"); const current = (await read()).backupServers?.[backupServerId];
    if (!current) return { status: "not_found", backupServerId };
    const revision = await backupServerRevision(current);
    if (value.expectedRevision !== undefined && value.expectedRevision !== revision) return { status: "conflict", backupServerId };
    return guarded("ptpp.backup_servers.delete", { backupServerId, ...(value.expectedRevision ? { expectedRevision: value.expectedRevision } : {}) }, request, "删除备份服务器配置（不删除远程文件）", [{ path: "backupServerId", before: backupServerId, after: "删除配置及自动上传引用" }], revision, (approvedRevision) => send("executePtpCommand", { command: "backup_servers.delete", input: { backupServerId, expectedRevision: approvedRevision }, source: "mcp" }));
  });
  register("ptpp.backup_servers.test", async (raw) => {
    const value = record(raw); const backupServerId = stringValue(value, "backupServerId");
    const server = value.configRef ? configForRef(stringValue(value, "configRef"), backupServerId) : undefined;
    return send("executePtpCommand", { command: "backup_servers.test", input: { backupServerId, ...(server ? { server } : {}) }, source: "mcp" });
  });

  register("ptpp.backups.restore_prepare", async (raw) => {
    prune(); if (prepared.size >= 8) throw new Error("Too many pending restore previews; release references or wait for expiry");
    const value = record(raw); let ref: string; let legacy = false; let ownedRef = false; let data: IBackupData | IParsedPtppBackup;
    if (value.fileRef !== undefined) {
      if (value.backupServerId !== undefined || value.fileKey !== undefined || value.secretRef !== undefined) throw new Error("Choose a local fileRef or remote file, not both");
      ref = stringValue(value, "fileRef"); const descriptor = references.list().find((item) => item.ref === ref);
      if (!descriptor || (descriptor.kind !== "backup" && descriptor.kind !== "legacy-backup")) return { status: "expired" };
      legacy = descriptor.kind === "legacy-backup";
      data = references.get(ref, descriptor.kind);
    } else {
      const backupServerId = stringValue(value, "backupServerId"); const fileKey = stringValue(value, "fileKey");
      const files = await send("getBackupHistory", backupServerId) as unknown[];
      const file = files.find((item, index) => projectBackupFile(item, index).fileKey === fileKey);
      const path = record(file).path;
      if (typeof path !== "string") return { status: "not_found", backupServerId, fileKey };
      const secretRef = value.secretRef === undefined ? undefined : stringValue(value, "secretRef");
      const config = !secretRef ? record(await send("getExtStorage", "config")) : {};
      const key = secretRef ? references.get<unknown>(secretRef, "secret", backupServerId) : record(config.backup).encryptionKey ?? "";
      if (typeof key !== "string") throw new Error("Secret reference must contain a decryption key");
      try { data = await send("getRemoteBackupData", { backupServerId, path, decryptKey: key }) as IBackupData; }
      catch { return { status: "failed", error: "Cannot read/decrypt backup; provide the correct key in PTPP and retry" }; }
      if (secretRef) references.remove(secretRef);
      ref = references.put("backup", data).ref; ownedRef = true;
    }
    try {
      const fields = legacy ? selectedFields((data as IParsedPtppBackup).availableFields, BackupFields) : availableBackupFields(data as IBackupData);
      if (!fields.length) throw new Error("Backup contains no supported data fields");
      const restoreToken = crypto.randomUUID(); const expiresAt = Math.min(now() + 10 * 60_000, references.list().find((entry) => entry.ref === ref)!.expiresAt);
      prepared.set(restoreToken, { ref, legacy, ownedRef, expiresAt, fields });
      const body = data as IBackupData;
      return { status: "ready", restoreToken, expiresAt, format: legacy ? "legacy" : "mv3", availableFields: fields,
        impact: { dataDomains: fields, overwriteDomains: fields.filter((field) => !["cookies", "userInfo"].includes(field)), hasCookies: fields.includes("cookies"), ...(legacy ? {} : { downloadHistoryCount: Array.isArray(body.downloadHistory) ? body.downloadHistory.length : 0, collectionItems: Array.isArray(body.collection?.items) ? body.collection.items.length : 0 }) },
        defaults: { fields, expandCookieMinutes: 0, keepExistUserInfo: true }, warnings: ["恢复不是事务；失败时已完成的数据域不会自动回滚", ...(fields.includes("config") ? ["恢复设置可能关闭当前 MCP 连接"] : [])] };
    } catch (error) { if (ownedRef) references.remove(ref); throw error; }
  });
  register("ptpp.backups.restore", async (raw, request) => {
    prune(); const value = record(raw); const restoreToken = stringValue(value, "restoreToken"); const item = prepared.get(restoreToken);
    if (!item) return { status: "expired", restoreToken };
    const fields = selectedFields(value.fields ?? item.fields, item.fields);
    const expandCookieMinutes = value.expandCookieMinutes ?? 0;
    if (typeof expandCookieMinutes !== "number" || !Number.isInteger(expandCookieMinutes) || expandCookieMinutes < -1 || expandCookieMinutes > 525600) throw new Error("expandCookieMinutes is invalid");
    if (value.keepExistUserInfo !== undefined && typeof value.keepExistUserInfo !== "boolean") throw new Error("keepExistUserInfo must be boolean");
    const keepExistUserInfo = value.keepExistUserInfo !== false;
    const input = { restoreToken, fields, expandCookieMinutes, keepExistUserInfo };
    return guarded("ptpp.backups.restore", input, request, "恢复所选备份数据域", [{ path: "fields", after: fields }, { path: "keepExistUserInfo", after: keepExistUserInfo }, { path: "expandCookieMinutes", after: expandCookieMinutes }], undefined, async () => {
      if ([...jobs.values()].some((job) => job.status === "running")) return { status: "conflict", error: "A restore is already running" };
      if (jobs.size >= 32) { const oldest = jobs.keys().next().value; if (oldest) jobs.delete(oldest); }
      const data = references.get<IBackupData | IParsedPtppBackup>(item.ref, item.legacy ? "legacy-backup" : "backup");
      references.remove(item.ref); prepared.delete(restoreToken);
      const restoreJobId = crypto.randomUUID(); const timestamp = now();
      const job: RestoreJob = { status: "running", createdAt: timestamp, updatedAt: timestamp, expiresAt: timestamp + 30 * 60_000, fields, completedFields: [], phase: "queued" };
      jobs.set(restoreJobId, job);
      void (async () => {
        try {
          if (item.legacy) {
            job.phase = "legacy-import";
            const parsed = data as IParsedPtppBackup;
            const result = record(await send("importPtppLegacyBackup", { ...parsed.payload, fields, expandCookieMinutes, keepExistUserInfo }));
            job.warningCount = Number(result.warningCount ?? 0) + Number(result.failedCookies ?? 0);
            if (outcome(result) !== "executed") throw new Error("Legacy restore failed");
            job.completedFields = [...fields]; job.status = job.warningCount ? "partial_failure" : "completed";
          } else if (options.restoreBackup) {
            const restored = await options.restoreBackup(data as IBackupData, { fields, expandCookieMinutes, keepExistUserInfo }, (progress) => { job.phase = progress.phase; job.completedFields = [...progress.completedFields]; job.currentField = progress.field; job.updatedAt = now(); });
            if (!restored) throw new Error("Backup service reported failure");
            job.status = "completed";
          } else {
            const result = await send("executePtpCommand", { command: "backups.restore", input: { restoreData: data, restoreOptions: { fields, expandCookieMinutes, keepExistUserInfo } }, source: "mcp" });
            if (outcome(result) !== "executed") throw new Error("Backup service reported failure");
            job.completedFields = [...fields]; job.status = "completed";
          }
          job.phase = "completed"; delete job.currentField;
        } catch (error) { job.status = job.completedFields.length ? "partial_failure" : "failed"; job.error = redactMcpText(error instanceof Error ? error.message : "Restore failed", 240); }
        finally { job.updatedAt = now(); job.expiresAt = now() + 30 * 60_000; }
      })();
      return { status: "queued", restoreJobId, totalFields: fields.length };
    });
  });
  register("ptpp.backups.restore_status", async (raw) => {
    prune(); const restoreJobId = stringValue(raw, "restoreJobId"); const job = jobs.get(restoreJobId);
    return job ? { restoreJobId, ...job, completedCount: job.completedFields.length, totalFields: job.fields.length, progressUnit: "data-domain", retryAutomatically: false } : { status: "not_found", restoreJobId };
  });
  register("ptpp.backups.export", async (raw, request) => {
    const fields = selectedFields(record(raw).fields, BackupFields);
    return guarded("ptpp.backups.export", { fields }, request, "导出选定数据域到本地备份 ZIP", [{ path: "fields", after: fields }], undefined, async () => {
      const result = await send("executePtpCommand", { command: "backups.export", input: { backupServerId: "local", backupFields: fields }, source: "mcp" });
      if (outcome(result) !== "executed") return { status: "failed", fileCreated: false };
      const receipt = { status: "executed", local: true, downloadStarted: true, fields, createdAt: now() };
      const outputRef = references.put("output", { text: JSON.stringify(receipt), mimeType: "application/json", filename: "ptpp-backup-export-receipt.json" });
      return { ...receipt, outputRef: outputRef.ref, receiptOnly: true, note: "ZIP is downloaded by Chrome; outputRef is the safe export receipt, not backup contents" };
    });
  });
  return { descriptors, handlers };
}
