import {
  normalizeMovieEntityCachePolicy,
  normalizeMovieExternalIds,
  selectExpiredMovieCacheKeys,
  selectMovieCachePruneKeys,
  type IMovieEntityCachePolicy,
  type IMovieEntityCacheRecord,
  type IMovieEntityCacheStats,
  type IMovieExternalIds,
  type IMovieSearchIdentity,
} from "@ptd/social";

import { sendMessage } from "@/messages.ts";
import type { IConfigPiniaStorageSchema } from "@/shared/types.ts";

import { ptdIndexDb } from "../../adapter/indexdb.ts";
import { pruneSocialInformationCache } from "../socialInformation.ts";
import { boundedNumber } from "./providers.ts";

export function getMovieCachePolicy(config: IConfigPiniaStorageSchema) {
  const cache = normalizeMovieEntityCachePolicy(config.socialSiteInformation?.movieEntityCache);
  return {
    ...cache,
    timeout: boundedNumber(config.socialSiteInformation?.timeout, 10_000, 1_000, 30_000),
  };
}

function aliasKeys(ids: IMovieExternalIds): string[] {
  return Object.entries(normalizeMovieExternalIds(ids)).map(([provider, id]) => `${provider}:${id}`);
}

export async function getCachedMovie(identity: IMovieSearchIdentity): Promise<IMovieEntityCacheRecord | undefined> {
  const db = await ptdIndexDb;
  const direct = await db.get("movie_entity", identity.canonicalKey);
  if (direct) return direct;
  for (const alias of aliasKeys(identity.ids)) {
    const canonical = await db.get("movie_alias", alias);
    if (!canonical) continue;
    const record = await db.get("movie_entity", canonical);
    if (record) return record;
  }
  return undefined;
}

async function deleteCachedMovie(key: string, record?: IMovieEntityCacheRecord): Promise<void> {
  const db = await ptdIndexDb;
  const cached = record ?? (await db.get("movie_entity", key));
  const tx = db.transaction(["movie_entity", "movie_alias"], "readwrite");
  await tx.objectStore("movie_entity").delete(key);
  for (const alias of aliasKeys(cached?.entity.ids ?? {})) {
    if ((await tx.objectStore("movie_alias").get(alias)) === key) {
      await tx.objectStore("movie_alias").delete(alias);
    }
  }
  await tx.done;
}

export async function pruneMovieEntityCache(policy: IMovieEntityCachePolicy, now = Date.now()): Promise<number> {
  const db = await ptdIndexDb;
  const keys = await db.getAllKeys("movie_entity");
  const records = await Promise.all(keys.map(async (key) => ({ key, record: await db.get("movie_entity", key) })));
  const normalized = records.map(({ key, record }) => ({
    key: String(key),
    lastAccessedAt: record?.lastAccessedAt ?? Number.NaN,
  }));
  const expiredKeys = new Set(selectExpiredMovieCacheKeys(normalized, policy.retentionMs, now));
  const remaining = normalized.filter((item) => !expiredKeys.has(item.key));
  const overflowKeys = selectMovieCachePruneKeys(remaining, policy.maxEntries);
  const pruneKeys = new Set([...expiredKeys, ...overflowKeys]);
  for (const item of records.filter(({ key }) => pruneKeys.has(String(key)))) {
    await deleteCachedMovie(item.key, item.record);
  }
  return pruneKeys.size;
}

export async function saveCachedMovie(
  record: IMovieEntityCacheRecord,
  previousKey: string | undefined,
  policy: IMovieEntityCachePolicy,
) {
  const db = await ptdIndexDb;
  const previousRecord = previousKey ? await db.get("movie_entity", previousKey) : undefined;
  const tx = db.transaction(["movie_entity", "movie_alias"], "readwrite");
  await tx.objectStore("movie_entity").put(record, record.entity.canonicalKey);
  for (const alias of aliasKeys(record.entity.ids)) {
    await tx.objectStore("movie_alias").put(record.entity.canonicalKey, alias);
  }
  if (previousKey && previousKey !== record.entity.canonicalKey) {
    await tx.objectStore("movie_entity").delete(previousKey);
    for (const alias of aliasKeys(previousRecord?.entity.ids ?? {})) {
      if ((await tx.objectStore("movie_alias").get(alias)) === previousKey) {
        await tx.objectStore("movie_alias").delete(alias);
      }
    }
  }
  await tx.done;
  await pruneMovieEntityCache(policy);
}

export async function clearMovieEntityCache() {
  const db = await ptdIndexDb;
  await Promise.all([db.clear("movie_entity"), db.clear("movie_alias")]);
}

export async function getMovieEntityCacheStats(): Promise<IMovieEntityCacheStats> {
  const config = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema;
  const policy = getMovieCachePolicy(config);
  await Promise.all([pruneMovieEntityCache(policy), pruneSocialInformationCache(policy.retentionMs)]);
  const records = await (await ptdIndexDb).getAll("movie_entity");
  return {
    count: records.length,
    approximateBytes: records.reduce((total, record) => total + new Blob([JSON.stringify(record)]).size, 0),
  };
}
