import axios from "axios";
import type { ISocialInformation } from "@ptd/social";
import {
  getMovieCanonicalKey,
  isMovieProviderRetryBlocked,
  mergeMovieExternalIds,
  normalizeMovieExternalIds,
  withMovieProviderTimeout,
  type IMovieEntityCacheRecord,
  type IMovieEntityFragment,
  type IMovieExternalIds,
  type IMovieSearchIdentity,
  type TMovieProviderName,
} from "@ptd/social";

import type { IConfigPiniaStorageSchema } from "@/shared/types.ts";

import { getSocialInformation } from "../socialInformation.ts";

export function boundedNumber(value: unknown, fallback: number, min: number, max: number) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.min(max, Math.max(min, numeric)) : fallback;
}

function splitValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(splitValues);
  if (typeof value !== "string") return [];
  return value
    .split(/\s*\/\s*|\s*,\s*/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function socialInformationToFragment(
  provider: "douban" | "imdb" | "tmdb" | "tvmaze",
  information: ISocialInformation | undefined,
): IMovieEntityFragment | undefined {
  if (!information || (!information.title && !information.poster && !information.ratingScore)) return undefined;
  const titles = splitValues(information.title);
  return {
    provider,
    updatedAt: information.createAt || Date.now(),
    ids: mergeMovieExternalIds(
      provider === "imdb"
        ? { imdb: information.id }
        : provider === "douban"
          ? { douban: information.id }
          : provider === "tmdb"
            ? { tmdb: information.id }
            : { tvmaze: information.id },
      information.external_ids as IMovieExternalIds,
    ),
    mediaType: information.mediaType,
    title: titles[0],
    originalTitle: information.originalTitle || titles[1],
    aliases: [...(information.aliases ?? []), ...titles.slice(1)],
    year: information.releaseYear,
    regions: splitValues(information.region),
    genres: information.genres,
    directors: information.directors,
    writers: information.writers,
    cast: information.cast,
    releaseDates: information.releaseDates,
    runtimes: information.runtimes,
    summary: information.summary,
    poster: information.poster,
    rating:
      information.ratingScore && information.ratingScore > 0
        ? {
            score: information.ratingScore,
            scale: 10,
            count: information.ratingCount,
            url:
              provider === "douban"
                ? `https://movie.douban.com/subject/${information.id}/`
                : provider === "imdb"
                  ? `https://www.imdb.com/title/${information.id}/`
                  : undefined,
          }
        : undefined,
  };
}

function credentialHeaders(value: string | undefined) {
  const credential = value?.trim();
  if (!credential) return { params: {}, headers: {} };
  return credential.startsWith("eyJ")
    ? { params: {}, headers: { Authorization: `Bearer ${credential}` } }
    : { params: { api_key: credential }, headers: {} };
}

export async function fetchTmdbFragment(
  identity: IMovieSearchIdentity,
  config: IConfigPiniaStorageSchema,
  timeout: number,
): Promise<IMovieEntityFragment | undefined> {
  const credential = config.socialSiteInformation?.socialSite?.tmdb?.apikey as string | undefined;
  if (!credential?.trim()) return undefined;
  const auth = credentialHeaders(credential);
  let tmdbId = identity.ids.tmdb;
  let mediaType = identity.mediaType;

  if (!tmdbId && identity.ids.imdb) {
    const { data } = await axios.get(`https://api.themoviedb.org/3/find/${identity.ids.imdb}`, {
      ...auth,
      params: { ...auth.params, external_source: "imdb_id", language: "zh-CN" },
      timeout,
    });
    const result = data.movie_results?.[0] ?? data.tv_results?.[0];
    if (!result?.id) return undefined;
    mediaType = data.movie_results?.[0] ? "movie" : "tv";
    tmdbId = `${mediaType}/${result.id}`;
  }

  if (!tmdbId) return undefined;
  const [kind, id] = tmdbId.split("/");
  if (!id || !["movie", "tv"].includes(kind)) return undefined;
  const { data } = await axios.get(`https://api.themoviedb.org/3/${kind}/${id}`, {
    ...auth,
    params: { ...auth.params, language: "zh-CN", append_to_response: "credits,external_ids" },
    timeout,
  });
  const updatedAt = Date.now();
  return {
    provider: "tmdb",
    updatedAt,
    ids: normalizeMovieExternalIds({
      tmdb: `${kind}/${id}`,
      imdb: data.imdb_id ?? data.external_ids?.imdb_id ?? identity.ids.imdb,
    }),
    mediaType: kind === "tv" ? "tv" : "movie",
    title: data.title ?? data.name,
    originalTitle: data.original_title ?? data.original_name,
    year: String(data.release_date ?? data.first_air_date ?? "").slice(0, 4),
    regions: (data.production_countries ?? []).map((item: any) => item.name).filter(Boolean),
    genres: (data.genres ?? []).map((item: any) => item.name).filter(Boolean),
    directors: (data.credits?.crew ?? []).filter((item: any) => item.job === "Director").map((item: any) => item.name),
    writers: (data.credits?.crew ?? [])
      .filter((item: any) => ["Writer", "Screenplay", "Story"].includes(item.job))
      .map((item: any) => item.name),
    cast: (data.credits?.cast ?? []).slice(0, 15).map((item: any) => item.name),
    releaseDates: splitValues(data.release_date ?? data.first_air_date),
    runtimes: data.runtime
      ? [`${data.runtime} min`]
      : (data.episode_run_time ?? []).map((item: number) => `${item} min`),
    summary: data.overview,
    poster: data.poster_path ? `https://image.tmdb.org/t/p/w500${data.poster_path}` : undefined,
  };
}

export async function fetchOmdbFragment(
  identity: IMovieSearchIdentity,
  config: IConfigPiniaStorageSchema,
  timeout: number,
): Promise<IMovieEntityFragment | undefined> {
  const socialConfig = config.socialSiteInformation?.socialSite as Record<string, Record<string, any>> | undefined;
  const apiKey = socialConfig?.omdb?.apikey as string | undefined;
  if (!apiKey?.trim() || !identity.ids.imdb) return undefined;
  const { data } = await axios.get("https://www.omdbapi.com/", {
    params: { apikey: apiKey.trim(), i: identity.ids.imdb, plot: "full" },
    timeout,
  });
  if (!data || data.Response === "False") throw new Error(data?.Error || "OMDb returned no result");
  const ratings = Object.fromEntries((data.Ratings ?? []).map((item: any) => [item.Source, item.Value]));
  const updatedAt = Date.now();
  const normalizedRatings: NonNullable<IMovieEntityFragment["ratings"]> = [];
  const imdbScore = Number.parseFloat(data.imdbRating);
  if (Number.isFinite(imdbScore) && imdbScore > 0) {
    normalizedRatings.push({
      source: "imdb",
      score: imdbScore,
      scale: 10,
      count: Number.parseInt(String(data.imdbVotes ?? "").replace(/\D/g, ""), 10) || undefined,
      url: `https://www.imdb.com/title/${identity.ids.imdb}/`,
    });
  }
  const rottenScore = Number.parseFloat(ratings["Rotten Tomatoes"]);
  if (Number.isFinite(rottenScore) && rottenScore > 0) {
    normalizedRatings.push({
      source: "rottentomatoes",
      score: rottenScore,
      scale: 100,
      url: "https://www.rottentomatoes.com/",
    });
  }
  const metacriticScore = Number.parseFloat(data.Metascore);
  if (Number.isFinite(metacriticScore) && metacriticScore > 0) {
    normalizedRatings.push({
      source: "metacritic",
      score: metacriticScore,
      scale: 100,
      url: "https://www.metacritic.com/",
    });
  }
  return {
    provider: "omdb",
    updatedAt,
    ids: { imdb: identity.ids.imdb },
    mediaType: data.Type === "series" ? "tv" : "movie",
    title: data.Title,
    year: String(data.Year ?? "").match(/\d{4}/)?.[0],
    regions: splitValues(data.Country),
    genres: splitValues(data.Genre),
    directors: splitValues(data.Director),
    writers: splitValues(data.Writer),
    cast: splitValues(data.Actors),
    releaseDates: splitValues(data.Released),
    runtimes: splitValues(data.Runtime),
    summary: data.Plot,
    poster: data.Poster && data.Poster !== "N/A" ? data.Poster : undefined,
    ratings: normalizedRatings,
  };
}

export async function fetchTvmazeFragment(
  identity: IMovieSearchIdentity,
  timeout: number,
): Promise<IMovieEntityFragment | undefined> {
  if (identity.mediaType !== "tv" && !identity.ids.tvmaze) return undefined;
  const url = identity.ids.tvmaze
    ? `https://api.tvmaze.com/shows/${identity.ids.tvmaze}`
    : `https://api.tvmaze.com/lookup/shows?imdb=${identity.ids.imdb}`;
  if (!identity.ids.tvmaze && !identity.ids.imdb) return undefined;
  const { data } = await axios.get(url, { timeout });
  return {
    provider: "tvmaze",
    updatedAt: Date.now(),
    ids: normalizeMovieExternalIds({ imdb: data.externals?.imdb, tvmaze: String(data.id) }),
    mediaType: "tv",
    title: data.name,
    year: String(data.premiered ?? "").slice(0, 4),
    genres: data.genres,
    releaseDates: splitValues(data.premiered),
    runtimes: data.runtime ? [`${data.runtime} min`] : [],
    summary: String(data.summary ?? "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    poster: data.image?.original ?? data.image?.medium,
    rating: data.rating?.average ? { score: data.rating.average, scale: 10 } : undefined,
  };
}

export async function resolveIdentity(
  identity: IMovieSearchIdentity,
  timeout: number,
  fetchPrimary = true,
): Promise<{ identity: IMovieSearchIdentity; primary?: IMovieEntityFragment }> {
  let ids = normalizeMovieExternalIds(identity.ids);
  let primary: IMovieEntityFragment | undefined;

  if (fetchPrimary && !ids.douban && ids.imdb) {
    try {
      const { data } = await axios.get<any[]>(
        `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(ids.imdb)}`,
        { timeout },
      );
      const exact = Array.isArray(data) ? data.find((item) => item?.id && item?.type === "movie") : undefined;
      if (exact?.id) ids = mergeMovieExternalIds(ids, { douban: String(exact.id) });
    } catch {}
  }

  if (fetchPrimary && ids.douban) {
    try {
      const info = await withMovieProviderTimeout(
        getSocialInformation("douban", ids.douban, { requireMetadata: true, requireExternalIds: true }),
        timeout,
        "douban",
      );
      primary = socialInformationToFragment("douban", info);
      ids = mergeMovieExternalIds(ids, primary?.ids);
    } catch {}
  }

  const canonicalKey = getMovieCanonicalKey(ids) || identity.canonicalKey;
  return {
    identity: {
      ...identity,
      ids,
      canonicalKey,
      title: primary?.title || identity.title,
      originalTitle: primary?.originalTitle || identity.originalTitle,
      aliases: Array.from(new Set([...(identity.aliases ?? []), ...(primary?.aliases ?? [])])),
      year: primary?.year || identity.year,
      mediaType: primary?.mediaType || identity.mediaType,
    },
    primary,
  };
}

export function providerBlocked(
  cached: IMovieEntityCacheRecord | undefined,
  provider: TMovieProviderName,
  forced: Set<TMovieProviderName>,
  now: number,
) {
  const status = cached?.providers[provider];
  return !forced.has(provider) && isMovieProviderRetryBlocked(status, now);
}
