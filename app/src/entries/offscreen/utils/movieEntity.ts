import {
  createMovieEntityRequestDeduper,
  getMovieCacheFreshness,
  getMovieEntityRequestKey,
  mergeMovieEntityFragments,
  restoreMovieSearchIdentity,
  sanitizeMovieProviderError,
  toMovieCachedIdentity,
  withMovieProviderTimeout,
  type IMovieEntityCacheRecord,
  type IMovieEntityFragment,
  type IMovieEntityRequest,
  type IMovieEntityResponse,
  type IMovieProviderStatus,
  type TMovieProviderName,
} from "@ptd/social";

import { onMessage, sendMessage } from "@/messages.ts";
import type { IConfigPiniaStorageSchema } from "@/shared/types.ts";

import { ptdIndexDb } from "../adapter/indexdb.ts";
import { fetchPosterDataUrl } from "./socialRecommendations.ts";
import { getSocialInformation, pruneSocialInformationCache } from "./socialInformation.ts";
import {
  fetchOmdbFragment,
  fetchTmdbFragment,
  fetchTvmazeFragment,
  providerBlocked,
  resolveIdentity,
  socialInformationToFragment,
} from "./movieEntity/providers.ts";
import {
  clearMovieEntityCache,
  getCachedMovie,
  getMovieCachePolicy,
  getMovieEntityCacheStats,
  pruneMovieEntityCache,
  saveCachedMovie,
} from "./movieEntity/cache.ts";

export { clearMovieEntityCache, getMovieEntityCacheStats };

const movieEntityRequests = createMovieEntityRequestDeduper<IMovieEntityResponse>();

async function aggregateMovieEntity(request: IMovieEntityRequest, config: IConfigPiniaStorageSchema) {
  const policy = getMovieCachePolicy(config);
  const forced = new Set(request.forceProviders ?? []);
  const initiallyCached = await getCachedMovie(request.identity);
  const now = Date.now();
  const initialFreshness = initiallyCached ? getMovieCacheFreshness(initiallyCached, now) : undefined;
  const needsMetadata = !initialFreshness?.metadataFresh;
  const needsRatings = !initialFreshness?.ratingsFresh;
  const shouldRun = (provider: TMovieProviderName) => {
    if (forced.size > 0) return forced.has(provider);
    return provider === "tmdb" ? needsMetadata : needsMetadata || needsRatings;
  };
  const requestIdentity = initiallyCached
    ? restoreMovieSearchIdentity(initiallyCached.identity, request.identity)
    : request.identity;
  const resolved = await resolveIdentity(requestIdentity, policy.timeout, shouldRun("douban"));
  const cached = initiallyCached ?? (await getCachedMovie(resolved.identity));
  const fragments: IMovieEntityFragment[] = resolved.primary ? [resolved.primary] : [];
  const providers: Partial<Record<TMovieProviderName, IMovieProviderStatus>> = { ...(cached?.providers ?? {}) };

  const jobs: Array<[TMovieProviderName, () => Promise<IMovieEntityFragment | undefined>]> = [];
  if (resolved.identity.ids.douban && !resolved.primary && shouldRun("douban")) {
    jobs.push([
      "douban",
      async () =>
        socialInformationToFragment(
          "douban",
          await getSocialInformation("douban", resolved.identity.ids.douban!, {
            force: forced.has("douban"),
            requireMetadata: true,
            requireExternalIds: true,
          }),
        ),
    ]);
  }
  if (resolved.identity.ids.imdb && shouldRun("imdb")) {
    jobs.push([
      "imdb",
      async () =>
        socialInformationToFragment(
          "imdb",
          await getSocialInformation("imdb", resolved.identity.ids.imdb!, { force: forced.has("imdb") }),
        ),
    ]);
  }
  if (shouldRun("tmdb")) jobs.push(["tmdb", () => fetchTmdbFragment(resolved.identity, config, policy.timeout)]);
  if (shouldRun("omdb")) jobs.push(["omdb", () => fetchOmdbFragment(resolved.identity, config, policy.timeout)]);

  const runnable = jobs.filter(([provider]) => !providerBlocked(cached, provider, forced, now));
  const settled = await Promise.allSettled(
    runnable.map(async ([provider, loader]) => ({
      provider,
      fragment: await withMovieProviderTimeout(loader(), policy.timeout, provider),
    })),
  );
  for (let index = 0; index < settled.length; index++) {
    const provider = runnable[index][0];
    const result = settled[index];
    if (result.status === "fulfilled") {
      if (result.value.fragment) {
        fragments.push(result.value.fragment);
        providers[provider] = { provider, state: "success", updatedAt: now };
      } else {
        providers[provider] = { provider, state: "skipped", updatedAt: now };
      }
    } else {
      providers[provider] = {
        provider,
        state: "failed",
        updatedAt: now,
        retryAfter: now + policy.negativeMs,
        ...sanitizeMovieProviderError(result.reason),
      };
    }
  }
  if (resolved.primary) providers.douban = { provider: "douban", state: "success", updatedAt: now };

  let entity = mergeMovieEntityFragments(resolved.identity, fragments, cached?.entity);
  const resolvedMediaType = entity.mediaType?.value ?? resolved.identity.mediaType;
  if (resolvedMediaType === "tv" && shouldRun("tvmaze") && !providerBlocked(cached, "tvmaze", forced, now)) {
    try {
      const fragment = await withMovieProviderTimeout(
        fetchTvmazeFragment({ ...resolved.identity, mediaType: "tv", ids: entity.ids }, policy.timeout),
        policy.timeout,
        "tvmaze",
      );
      if (fragment) {
        entity = mergeMovieEntityFragments(resolved.identity, [fragment], entity);
        providers.tvmaze = { provider: "tvmaze", state: "success", updatedAt: now };
      } else {
        providers.tvmaze = { provider: "tvmaze", state: "skipped", updatedAt: now };
      }
    } catch (error) {
      providers.tvmaze = {
        provider: "tvmaze",
        state: "failed",
        updatedAt: now,
        retryAfter: now + policy.negativeMs,
        ...sanitizeMovieProviderError(error),
      };
    }
  }

  const poster = await fetchPosterDataUrl("all", entity.poster?.value);
  if (poster && entity.poster) entity.poster = { ...entity.poster, value: poster };
  const metadataRefreshed = fragments.some((fragment) =>
    [
      fragment.title,
      fragment.originalTitle,
      fragment.aliases,
      fragment.year,
      fragment.regions,
      fragment.genres,
      fragment.directors,
      fragment.writers,
      fragment.cast,
      fragment.releaseDates,
      fragment.runtimes,
      fragment.summary,
      fragment.poster,
    ].some((value) => (Array.isArray(value) ? value.length > 0 : Boolean(value))),
  );
  const ratingsRefreshed = fragments.some((fragment) => Boolean(fragment.rating) || Boolean(fragment.ratings?.length));
  const cachedIdentity = toMovieCachedIdentity({
    ...resolved.identity,
    ids: entity.ids,
    canonicalKey: entity.canonicalKey,
  });
  const record: IMovieEntityCacheRecord = {
    identity: cachedIdentity,
    entity,
    providers,
    metadataExpiresAt: metadataRefreshed ? now + policy.metadataMs : (cached?.metadataExpiresAt ?? now),
    ratingsExpiresAt: ratingsRefreshed ? now + policy.ratingMs : (cached?.ratingsExpiresAt ?? now),
    lastAccessedAt: now,
  };
  if (policy.enabled) await saveCachedMovie(record, cached?.entity.canonicalKey, policy);
  return {
    identity: restoreMovieSearchIdentity(cachedIdentity, request.identity),
    entity,
    providers,
    fromCache: false,
    stale: getMovieCacheFreshness(record, Date.now()).stale,
  } satisfies IMovieEntityResponse;
}

export async function getMovieEntity(request: IMovieEntityRequest): Promise<IMovieEntityResponse> {
  const config = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema;
  const policy = getMovieCachePolicy(config);
  if (policy.enabled) {
    await Promise.all([pruneMovieEntityCache(policy), pruneSocialInformationCache(policy.retentionMs)]);
  }
  const cached = policy.enabled ? await getCachedMovie(request.identity) : undefined;
  const force = (request.forceProviders?.length ?? 0) > 0;
  if (cached && !force) {
    const freshness = getMovieCacheFreshness(cached);
    if (!freshness.stale || request.allowStale !== false) {
      cached.lastAccessedAt = Date.now();
      await (await ptdIndexDb).put("movie_entity", cached, cached.entity.canonicalKey);
      return {
        identity: restoreMovieSearchIdentity(cached.identity, request.identity),
        entity: cached.entity,
        providers: cached.providers,
        fromCache: true,
        stale: freshness.stale,
      };
    }
  }

  const key = getMovieEntityRequestKey(request);
  return movieEntityRequests.run(key, () => aggregateMovieEntity(request, config));
}

onMessage("getMovieEntity", async ({ data }) => getMovieEntity(data));
onMessage("clearMovieEntityCache", async () => clearMovieEntityCache());
onMessage("getMovieEntityCacheStats", async () => getMovieEntityCacheStats());
