import type { TorrentClientMetaData } from "@ptd/downloader";
import type { ISiteMetadata, ISiteUserConfig } from "@ptd/site";
import type { IDownloaderMetadata } from "./types.ts";

export function assertConfigurationObject(raw: unknown): asserts raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Configuration must be an object");
  const visit = (value: unknown, depth = 0) => {
    if (depth > 20) throw new Error("Configuration nesting is too deep");
    if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Unsafe configuration key");
      visit(item, depth + 1);
    }
    else if (typeof value === "function" || typeof value === "symbol") throw new Error("Configuration must be serializable");
  };
  visit(raw);
}

export function validateConfigUrl(raw: unknown, required = true): void {
  if (!required && (raw === undefined || raw === "")) return;
  if (typeof raw !== "string" || raw.length > 4_096) throw new Error("Invalid configuration address");
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Invalid configuration address"); }
  if (!["https:", "http:"].includes(url.protocol)) throw new Error("Configuration address must use HTTP or HTTPS");
}

function numberRange(raw: unknown, key: string, min: number, max: number): void {
  if (raw !== undefined && (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max)) throw new Error(`${key} is invalid`);
}

export function validateDownloaderConfiguration(raw: unknown, metadata: TorrentClientMetaData): IDownloaderMetadata {
  assertConfigurationObject(raw);
  const value = structuredClone(raw) as unknown as IDownloaderMetadata;
  if (typeof value.id !== "string" || !value.id || value.id.length > 160) throw new Error("Downloader ID is required");
  if (typeof value.type !== "string" || !value.type) throw new Error("Downloader type is required");
  if (typeof value.name !== "string" || !value.name.trim() || value.name.length > 160) throw new Error("Downloader name is required");
  validateConfigUrl(value.address);
  numberRange(value.timeout, "timeout", 0, 600_000);
  numberRange(value.autoFlushStatus, "autoFlushStatus", 0, 86_400);
  numberRange(value.sortIndex === undefined ? undefined : Number(value.sortIndex), "sortIndex", -10_000, 100_000);
  if (value.sortIndex !== undefined) value.sortIndex = Number(value.sortIndex);
  for (const field of ["username", "password"] as const) if (value[field] !== undefined && (typeof value[field] !== "string" || value[field]!.length > 16_384)) throw new Error(`Invalid ${field}`);
  for (const key of ["suggestFolders", "suggestTags", "excludedSites"] as const) {
    if (value[key] !== undefined && (!Array.isArray(value[key]) || value[key]!.length > 500 || value[key]!.some((entry) => typeof entry !== "string" || entry.length > 4_096))) throw new Error(`Invalid ${key}`);
  }
  for (const [key, enabled] of Object.entries(value.feature ?? {})) {
    if (!(key in metadata.feature) || typeof enabled !== "boolean") throw new Error("Invalid downloader feature");
    if (enabled && !metadata.feature[key as keyof typeof metadata.feature]?.allowed) throw new Error("Unsupported downloader feature");
  }
  for (const [key, setting] of Object.entries(value.advanceAddTorrentOptions ?? {})) {
    const field = metadata.advanceAddTorrentOptions?.find((item) => item.key === key);
    if (!field) throw new Error("Unknown downloader advanced option");
    if (typeof setting !== field.type || (typeof setting === "number" && !Number.isFinite(setting))) throw new Error("Invalid downloader advanced option type");
  }
  for (const field of metadata.advanceAddTorrentOptions ?? []) if (field.required && value.advanceAddTorrentOptions?.[field.key] === undefined && field.defaultValue === undefined) throw new Error("Required downloader advanced option is missing");
  delete value.valid;
  return value;
}

export function validateSiteConfiguration(raw: unknown, definition: ISiteMetadata): ISiteUserConfig {
  assertConfigurationObject(raw);
  const value = structuredClone(raw) as ISiteUserConfig;
  validateConfigUrl(value.url, false);
  if (value.sortIndex !== undefined) value.sortIndex = Number(value.sortIndex);
  numberRange(value.sortIndex, "sortIndex", 0, 100_000);
  numberRange(value.timeout, "timeout", 0, 600_000);
  numberRange(value.downloadInterval, "downloadInterval", 0, 86_400);
  numberRange(value.uploadSpeedLimit, "uploadSpeedLimit", 0, 1_024);
  for (const key of ["isOffline", "allowSearch", "allowQueryUserInfo", "allowContentScript", "signInEnabled"] as const) if (value[key] !== undefined && typeof value[key] !== "boolean") throw new Error(`Invalid ${key}`);
  if (value.groups !== undefined && (!Array.isArray(value.groups) || value.groups.length > 50 || value.groups.some((group) => typeof group !== "string" || group.length > 80))) throw new Error("Invalid site groups");
  for (const [key, setting] of Object.entries(value.inputSetting ?? {})) {
    if (!definition.userInputSettingMeta?.some((field) => field.name === key)) throw new Error("Unknown site input field");
    if (typeof setting !== "string" || setting.length > 16_384) throw new Error("Invalid site input value");
  }
  if (!definition.isDead && !value.isOffline) for (const field of definition.userInputSettingMeta ?? []) if (field.required && !value.inputSetting?.[field.name]?.trim()) throw new Error("Required site input is missing");
  for (const [key, entry] of Object.entries(value.merge?.searchEntry ?? {})) {
    if (!definition.searchEntry?.[key]) throw new Error("Unknown site search entry");
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") throw new Error("Invalid search entry state");
  }
  delete value.valid;
  return value;
}
