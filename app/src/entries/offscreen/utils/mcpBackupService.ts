import type { IBackupMetadata } from "@ptd/backupServer";
import type { IBackupServerMetadata, IMetadataPiniaStorageSchema } from "@/shared/types.ts";
import { BackupFields } from "@/shared/types.ts";
import { CURRENT_BACKUP_FIELDS_VERSION } from "@foundation/backup/policy";
import { createBackupVerificationKey, normalizeBackupRetentionPolicy } from "@foundation/backup/retention";
import type { TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { redactMcpText } from "@/shared/mcpRedaction.ts";

export type JsonObject = Record<string, unknown>;
export const backupSensitiveKey = /address|url|login|user(name)?|pass(word)?|token|secret|key|cookie|credential|path|directory|bucket/i;
export const backupRecord = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const editableKeys = ["name", "enabled", "backupFields", "backupInterval", "retentionPolicy", "config"] as const;
const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sorted(item)])) : value;

export async function backupServerRevision(server: IBackupServerMetadata | undefined): Promise<string> {
  if (!server) return "absent";
  const data = Object.fromEntries(["id", "type", ...editableKeys].map((key) => [key, (server as unknown as JsonObject)[key]]));
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(sorted(data))));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function integer(value: unknown, minimum: number, maximum: number, name: string) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) throw new Error(`${name} is outside the allowed range`);
}

export function validateBackupPatch(raw: unknown, definition: IBackupMetadata<any>, allowSensitive = false): JsonObject {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("patch must be an object");
  const value = raw as JsonObject;
  for (const key of Object.keys(value)) if (!(editableKeys as readonly string[]).includes(key)) throw new Error(`Unsupported backup field: ${key}`);
  const patch = structuredClone(value);
  if (value.name !== undefined && (typeof value.name !== "string" || !value.name.trim() || value.name.length > 160)) throw new Error("name is invalid");
  if (typeof value.name === "string") patch.name = value.name.trim();
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error("enabled must be boolean");
  if (value.backupFields !== undefined) {
    if (!Array.isArray(value.backupFields) || !value.backupFields.length || value.backupFields.some((field) => !(BackupFields as readonly unknown[]).includes(field))) throw new Error("backupFields is invalid");
    patch.backupFields = [...new Set(value.backupFields)];
  }
  if (value.backupInterval !== undefined && (typeof value.backupInterval !== "number" || !Number.isFinite(value.backupInterval) || value.backupInterval < 0 || value.backupInterval > 48)) throw new Error("backupInterval is invalid");
  if (value.config !== undefined) {
    if (!value.config || typeof value.config !== "object" || Array.isArray(value.config)) throw new Error("config must be an object");
    const fields = new Map(definition.requiredField.map((field) => [String(field.key), field]));
    for (const [key, item] of Object.entries(value.config)) {
      const field = fields.get(key);
      if (!field) throw new Error(`Unsupported dynamic backup field: ${key}`);
      if (!allowSensitive && backupSensitiveKey.test(key)) throw new Error(`Use a page-local reference for config.${key}`);
      if (field.type === "boolean" ? typeof item !== "boolean" : typeof item !== "string" || item.length > 16_384) throw new Error(`config.${key} is invalid`);
    }
  }
  if (value.retentionPolicy !== undefined) {
    if (!value.retentionPolicy || typeof value.retentionPolicy !== "object" || Array.isArray(value.retentionPolicy)) throw new Error("retentionPolicy must be an object");
    const policy = value.retentionPolicy as JsonObject;
    for (const [key, item] of Object.entries(policy)) {
      if (key === "enabled") { if (typeof item !== "boolean") throw new Error("retentionPolicy.enabled must be boolean"); }
      else if (key === "strategy") { if (item !== "age" && item !== "count") throw new Error("retentionPolicy.strategy is invalid"); }
      else if (["maxAgeDays", "keepLatest", "minKeep"].includes(key)) integer(item, 1, key === "maxAgeDays" ? 36500 : 10000, key);
      else if (key === "tiered") {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("tiered must be an object");
        for (const [tierKey, tierValue] of Object.entries(item)) {
          if (tierKey === "enabled") { if (typeof tierValue !== "boolean") throw new Error("tiered.enabled must be boolean"); }
          else if (["recentCount", "weeklyCount", "monthlyCount"].includes(tierKey)) integer(tierValue, 0, 10000, tierKey);
          else if (tierKey === "timeZone") {
            if (typeof tierValue !== "string" || tierValue.length > 80) throw new Error("timeZone is invalid");
            try { new Intl.DateTimeFormat("en", { timeZone: tierValue }).format(0); } catch { throw new Error("timeZone is invalid"); }
          } else throw new Error(`Unsupported tiered field: ${tierKey}`);
        }
      } else throw new Error(`Unsupported retention field: ${key}`);
    }
  }
  if (!Object.keys(patch).length) throw new Error("Empty backup patch");
  return patch;
}

export interface BackupServiceOptions {
  getMetadata: (type: string) => Promise<IBackupMetadata<any>>;
  serverTypes: string[];
  testServer: (server: IBackupServerMetadata) => Promise<boolean>;
}

/** Shared by options UI and MCP: credentials stay inside this service. */
export function createMcpBackupCommandService(send: TMcpMessage, options: BackupServiceOptions) {
  let pending: Promise<unknown> = Promise.resolve();
  const read = async () => structuredClone(await send("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const execute = async (command: string, input: unknown): Promise<unknown> => {
    const value = backupRecord(input);
    const rawServer = backupRecord(value.server);
    const backupServerId = typeof value.backupServerId === "string" ? value.backupServerId : String(rawServer.id ?? "");
    if (!backupServerId || backupServerId.length > 240) throw new Error("backupServerId is invalid");
    let metadata = await read();
    const current = metadata.backupServers?.[backupServerId];
    if (value.expectedRevision !== undefined && value.expectedRevision !== await backupServerRevision(current)) return { status: "conflict", backupServerId };
    if (command === "backup_servers.test") {
      const draft = value.server ? rawServer as unknown as IBackupServerMetadata : current;
      if (!draft || !options.serverTypes.includes(draft.type)) return { status: "not_found", backupServerId };
      try { return { status: await options.testServer(draft) ? "executed" : "failed", backupServerId }; }
      catch (error) { return { status: "failed", backupServerId, error: redactMcpText(error instanceof Error ? error.message : "Connection failed", 240) }; }
    }
    if (command === "backup_servers.delete") {
      if (!current) return { status: "not_found", backupServerId };
      // Cancel while the server still exists so the persisted retry state is cleared.
      await send("cancelBackupRetry", backupServerId);
      metadata = await read();
      const config = structuredClone(await send("getExtStorage", "config"));
      if (config?.backup?.autoUploadUserData?.serverId === backupServerId) {
        config.backup.autoUploadUserData = { enabled: false, serverId: "" };
        await send("setExtStorage", { key: "config", value: config });
      }
      delete metadata.backupServers[backupServerId];
      await send("setExtStorage", { key: "metadata", value: metadata });
      return { status: "executed", backupServerId, removed: true };
    }
    if (command !== "backup_servers.save") throw new Error("Unsupported backup-server command");
    const type = current?.type ?? String(rawServer.type ?? "");
    if (!options.serverTypes.includes(type)) throw new Error("Unsupported backup server type");
    if (current && rawServer.type !== undefined && current.type !== rawServer.type) throw new Error("Backup server type cannot change");
    const definition = await options.getMetadata(type);
    const rawPatch = value.server ? Object.fromEntries(editableKeys.filter((key) => rawServer[key] !== undefined).map((key) => [key, rawServer[key]])) : value.patch;
    const patch = validateBackupPatch(rawPatch, definition, true);
    const server = structuredClone(current ?? {
      id: backupServerId, type, name: type, config: {}, enabled: true,
      backupFields: [...BackupFields], backupNamespaceId: crypto.randomUUID(), backupVerificationKey: createBackupVerificationKey(),
    }) as IBackupServerMetadata;
    for (const key of editableKeys) {
      if (patch[key] === undefined) continue;
      if (key === "config") server.config = { ...server.config, ...backupRecord(patch.config) } as IBackupServerMetadata["config"];
      else if (key === "retentionPolicy") {
        const policy = backupRecord(patch.retentionPolicy);
        server.retentionPolicy = normalizeBackupRetentionPolicy({ ...server.retentionPolicy, ...policy, tiered: { ...server.retentionPolicy?.tiered, ...backupRecord(policy.tiered) } });
      } else (server as unknown as JsonObject)[key] = structuredClone(patch[key]);
    }
    if (!server.name.trim()) throw new Error("name is required");
    // UI and MCP apply exactly the same schedule changes, preserving ownership keys.
    server.backupFieldsVersion = CURRENT_BACKUP_FIELDS_VERSION;
    server.retentionPolicy = normalizeBackupRetentionPolicy(server.retentionPolicy);
    const intervalChanged = current?.backupInterval !== server.backupInterval;
    if (intervalChanged) server.nextBackupAt = server.backupInterval && server.backupInterval > 0 ? (server.lastBackupAt ?? Date.now()) + (server.lastBackupAt ? server.backupInterval * 3600_000 : 0) : undefined;
    metadata.backupServers ??= {};
    metadata.backupServers[backupServerId] = server;
    await send("setExtStorage", { key: "metadata", value: metadata });
    if (!server.enabled || intervalChanged) await send("cancelBackupRetry", backupServerId);
    return { status: "executed", backupServerId, changed: Object.keys(patch), revision: await backupServerRevision(server) };
  };
  return {
    execute(command: string, input: unknown) {
      const result = pending.then(() => execute(command, input));
      pending = result.catch(() => undefined);
      return result;
    },
  };
}
