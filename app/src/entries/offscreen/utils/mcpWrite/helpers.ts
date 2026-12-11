import { redactMcpText } from "@/shared/mcpRedaction.ts";
import type { TMcpMessage } from "../mcpBusinessCapabilities.ts";

export type JsonObject = Record<string, unknown>;

export const idSchema = { type: "string", minLength: 1, maxLength: 240 };
export const idsSchema = { type: "array", items: idSchema, minItems: 1, maxItems: 100 };

export const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

export function record(input: unknown): JsonObject {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as JsonObject) : {};
}

export function stringValue(input: unknown, key: string, max = 240): string {
  const value = record(input)[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value.trim().slice(0, max);
}

export function boolValue(input: unknown, key: string, fallback = false): boolean {
  const value = record(input)[key];
  return typeof value === "boolean" ? value : fallback;
}

export function safeSummary(input: unknown): unknown {
  if (typeof input === "string") return redactMcpText(input, 180);
  if (Array.isArray(input)) return input.slice(0, 20).map(safeSummary);
  if (input && typeof input === "object") {
    return Object.fromEntries(
      Object.entries(input as JsonObject)
        .slice(0, 20)
        .map(([key, value]) => [key, safeSummary(value)]),
    );
  }
  return input;
}

export interface DownloaderTorrentInput {
  downloaderId: string;
  torrentIds: string[];
  removeData: boolean;
}

/**
 * Normalize the legacy single-task input and the batch form to one stable
 * confirmation fingerprint so an approved token cannot be reused across sets.
 */
export function downloaderTorrentInput(raw: unknown, allowRemoveData: boolean): DownloaderTorrentInput {
  const value = record(raw);
  const downloaderId = stringValue(value, "downloaderId", 160);
  const candidates: string[] = [];
  if (typeof value.torrentId === "string" && value.torrentId.trim()) candidates.push(value.torrentId.trim());
  if (Array.isArray(value.torrentIds)) {
    for (const item of value.torrentIds) {
      if (typeof item === "string" && item.trim()) candidates.push(item.trim());
    }
  }
  const torrentIds = [...new Set(candidates.map((item) => item.slice(0, 240)))];
  if (!torrentIds.length) throw new Error("torrentId or torrentIds is required");
  if (torrentIds.length > 100) throw new Error("torrentIds must contain 1 to 100 items");
  const removeData = allowRemoveData ? boolValue(value, "removeData") : false;
  return { downloaderId, torrentIds, removeData };
}

function clientTorrentRows(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  const data = (value as JsonObject).data;
  return Array.isArray(data) ? data : [];
}

function clientTorrentIdSet(value: unknown): Set<string> {
  const ids = new Set<string>();
  for (const item of clientTorrentRows(value)) {
    if (!item || typeof item !== "object") continue;
    const candidate = (item as JsonObject).id ?? (item as JsonObject).hash;
    if (candidate !== undefined && candidate !== null) ids.add(String(candidate));
  }
  return ids;
}

export async function missingDownloaderTorrentIds(
  sendMessage: TMcpMessage,
  downloaderId: string,
  torrentIds: string[],
): Promise<string[]> {
  const list = await sendMessage("getClientTorrents", downloaderId);
  const existing = clientTorrentIdSet(list);
  return torrentIds.filter((torrentId) => !existing.has(torrentId));
}

function fnv1aKey(source: string): string {
  let hash = 2166136261;
  for (let i = 0; i < source.length; i += 1) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return `item-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function collectionItemKey(item: JsonObject, index: number): string {
  const site = typeof item.siteId === "string" ? item.siteId : "site";
  const title = typeof item.title === "string" ? redactMcpText(item.title, 180) : "item";
  const time = typeof item.time === "number" && Number.isFinite(item.time) ? item.time : index;
  const explicit =
    typeof item.id === "string" && item.id.trim()
      ? item.id.trim()
      : typeof item.link === "string" && item.link.trim()
        ? item.link.trim()
        : undefined;
  return fnv1aKey(explicit ?? `${site}|${title}|${time}`);
}

function legacyCollectionItemKey(item: JsonObject, index: number): string {
  const site = typeof item.siteId === "string" ? item.siteId : "site";
  const title = typeof item.title === "string" ? redactMcpText(item.title, 180) : "item";
  const time = typeof item.time === "number" && Number.isFinite(item.time) ? item.time : index;
  return fnv1aKey(`${site}|${title}|${time}`);
}

export function matchesCollectionItemKey(item: JsonObject, index: number, key: string): boolean {
  return collectionItemKey(item, index) === key || legacyCollectionItemKey(item, index) === key;
}
