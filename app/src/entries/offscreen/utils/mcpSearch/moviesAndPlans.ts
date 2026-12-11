import type { ISiteMetadata } from "@ptd/site";
import {
  createMovieIdentityFromSuggestion,
  normalizeMovieExternalIds,
  parseDirectMovieIdentity,
  type TMovieProviderName,
} from "../../../../packages/social/movieEntity.ts";
import type { ISocialMovieSuggestion } from "../../../../packages/social/movieSuggestions.ts";
import type {
  ISocialRecommendationItem,
  TSocialRecommendationCategory,
} from "../../../../packages/social/recommendations.ts";
import { redactMcpText } from "../../../shared/mcpRedaction.ts";
import { resolveSearchSolution } from "../../../shared/searchPlan.ts";
import type { IMetadataPiniaStorageSchema } from "../../../shared/types.ts";
import type { TMcpMessage } from "../mcpBusinessCapabilities.ts";
import {
  integer,
  type JsonObject,
  objectSchema,
  record,
  safeMovie,
  safeRecommendation,
  type SearchRegisterFn,
  stringSchema,
  text,
} from "./schemas.ts";

interface MoviesAndPlansDeps {
  register: SearchRegisterFn;
  sendMessage: TMcpMessage;
  candidates: Map<string, { item: ISocialMovieSuggestion; expiresAt: number }>;
  prune: () => void;
  scheduleExpiry: () => void;
  metadata: () => Promise<IMetadataPiniaStorageSchema>;
  readSite: (id: string) => Promise<ISiteMetadata>;
  ttl: number;
  now: () => number;
  createId: () => string;
}

export function registerMovieAndPlanCapabilities(deps: MoviesAndPlansDeps) {
  const { register, sendMessage, candidates, prune, scheduleExpiry, metadata, readSite, ttl, now, createId } = deps;

  register(
    "ptpp.movies.search",
    "query",
    "查询影片候选（片名、年份、IMDb/豆瓣 ID）。多个同名候选时请让用户选择，不猜测影片。",
    objectSchema({ query: stringSchema, count: { type: "integer", minimum: 1, maximum: 10 } }, ["query"]),
    async (input) => {
      prune();
      const value = record(input, ["query", "count"]);
      const query = text(value.query, 240, true)!;
      const count = integer(value.count, 5, 1, 10);
      const response = await sendMessage("queryMovieSuggestions", { query, count });
      const items = (Array.isArray(response?.items) ? response.items : [])
        .slice(0, count)
        .map((item: ISocialMovieSuggestion) => {
          const ref = createId();
          candidates.set(ref, { item, expiresAt: now() + ttl });
          return safeMovie(item, ref);
        });
      while (candidates.size > 100) candidates.delete(candidates.keys().next().value!);
      scheduleExpiry();
      return {
        items,
        failed: response?.failed === true,
        fromCache: response?.fromCache === true,
        ambiguous: items.length > 1,
      };
    },
  );

  register(
    "ptpp.movies.get",
    "query",
    "读取候选或明确 IMDb/豆瓣 ID 的资料与评分，复用插件影片资料来源；可请求刷新或仅重试指定 provider。失败时仍可直接搜索关键词。",
    objectSchema({
      candidateRef: { type: "string", minLength: 1, maxLength: 100 },
      imdbId: { type: "string", pattern: "^tt[0-9]{7,10}$" },
      doubanId: { type: "string", pattern: "^[0-9]{5,12}$" },
      refresh: { type: "boolean" },
      providers: {
        type: "array",
        items: { type: "string", enum: ["douban", "imdb", "tmdb", "omdb", "tvmaze"] },
        maxItems: 5,
      },
    }),
    async (input) => {
      prune();
      const value = record(input, ["candidateRef", "imdbId", "doubanId", "refresh", "providers"]);
      const specified = [value.candidateRef, value.imdbId, value.doubanId].filter((item) => item !== undefined);
      if (specified.length !== 1) throw new Error("Choose a candidate or one external ID");
      let identity;
      if (value.candidateRef) {
        const candidate = candidates.get(text(value.candidateRef, 100, true)!);
        if (!candidate) throw new Error("Movie candidate expired");
        const enriched = await sendMessage("getMovieSuggestionDetails", { item: candidate.item });
        identity = createMovieIdentityFromSuggestion(
          enriched.item ?? candidate.item,
          (enriched.item ?? candidate.item).searchTerm,
        );
      } else {
        const imdb = text(value.imdbId, 12);
        const douban = text(value.doubanId, 12);
        if ((imdb && !/^tt\d{7,10}$/.test(imdb)) || (douban && !/^\d{5,12}$/.test(douban))) {
          throw new Error("Invalid movie ID");
        }
        identity = parseDirectMovieIdentity(imdb ? `imdb|${imdb}` : `douban|${douban}`);
      }
      if (!identity) throw new Error("Movie identity unavailable");
      const providerNames = new Set<TMovieProviderName>(["douban", "imdb", "tmdb", "tvmaze", "omdb"]);
      const providers = Array.isArray(value.providers)
        ? [
            ...new Set(
              value.providers.filter(
                (provider): provider is TMovieProviderName =>
                  typeof provider === "string" && providerNames.has(provider as TMovieProviderName),
              ),
            ),
          ]
        : [];
      const response = await sendMessage("getMovieEntity", {
        identity,
        allowStale: value.refresh === true ? false : true,
        ...(providers.length ? { forceProviders: providers } : {}),
      });
      const entity = response?.entity ?? {};
      const details: JsonObject = {};
      for (const key of [
        "title",
        "originalTitle",
        "aliases",
        "year",
        "mediaType",
        "regions",
        "genres",
        "directors",
        "writers",
        "cast",
        "releaseDates",
        "runtimes",
        "summary",
      ]) {
        const field = entity[key];
        if (typeof field?.value === "string") {
          details[key] = { value: redactMcpText(field.value, key === "summary" ? 3_000 : 500), source: field.source };
        } else if (Array.isArray(field?.value)) {
          details[key] = {
            value: field.value
              .filter((item: unknown) => typeof item === "string")
              .slice(0, 20)
              .map((item: string) => redactMcpText(item, 160)),
            source: field.source,
          };
        }
      }
      return {
        ids: normalizeMovieExternalIds(entity.ids ?? identity.ids),
        title: redactMcpText(identity.title, 500),
        details,
        ratings: Object.values(entity.ratings ?? {}).map((rating: any) => ({
          source: rating.source,
          score: rating.score,
          scale: rating.scale,
          count: rating.count,
        })),
        providers: Object.values(response?.providers ?? {}).map((provider: any) => ({
          provider: provider.provider,
          state: provider.state,
          errorCode: provider.errorCode,
        })),
        fromCache: response?.fromCache === true,
        stale: response?.stale === true,
      };
    },
  );

  register(
    "ptpp.movies.recommendations",
    "query",
    "读取影片、剧集和动漫推荐；可刷新推荐缓存并按类别筛选，选择后可将返回的条目交给 movies.get 或 search.start。",
    objectSchema({
      flush: { type: "boolean" },
      category: { type: "string", enum: ["movie", "tv", "variety", "anime"] },
      count: { type: "integer", minimum: 1, maximum: 40 },
    }),
    async (input) => {
      const value = record(input, ["flush", "category", "count"]);
      const result = await sendMessage("getSocialRecommendations", { flush: value.flush === true, enrichment: "all" });
      const category = typeof value.category === "string" ? (value.category as TSocialRecommendationCategory) : undefined;
      const count = integer(value.count, 20, 1, 40);
      const items = (Array.isArray(result?.items) ? result.items : [])
        .filter((item: ISocialRecommendationItem) => !category || item.category === category)
        .slice(0, count)
        .map((item: ISocialRecommendationItem) => {
          const candidateRef = item.site === "douban" ? createId() : undefined;
          if (candidateRef) {
            candidates.set(candidateRef, {
              item: {
                site: "douban",
                id: item.id,
                title: item.title,
                originalTitle: item.titles?.[0],
                year: item.releaseYear,
                sourceUrl: "",
                searchTerm: `douban|${item.id}`,
              },
              expiresAt: now() + ttl,
            });
          }
          return { ...safeRecommendation(item), ...(candidateRef ? { candidateRef } : {}) };
        });
      while (candidates.size > 100) candidates.delete(candidates.keys().next().value!);
      scheduleExpiry();
      return { items, hasFailedSources: result?.hasFailedSources === true, refreshed: value.flush === true };
    },
  );

  register(
    "ptpp.search.plans",
    "query",
    "读取可用搜索方案和默认方案。按返回 ID 搜索，默认方案遵循用户当前配置。",
    objectSchema({}),
    async (input) => {
      record(input, []);
      const stored = await metadata();
      const defaultPlan = await resolveSearchSolution(stored, readSite, "default");
      const allPlan = await resolveSearchSolution(stored, readSite, "all");
      return {
        defaultSolutionId: stored.defaultSolutionId || "default",
        items: [
          {
            id: "default",
            name: "默认搜索方案",
            siteCount: new Set(defaultPlan?.solutions.map((entry) => entry.siteId)).size,
            default: true,
          },
          {
            id: "all",
            name: "全部可搜索站点",
            siteCount: new Set(allPlan?.solutions.map((entry) => entry.siteId)).size,
            default: false,
          },
          ...Object.values(stored.solutions ?? {})
            .filter((plan) => plan.enabled !== false)
            .map((plan) => ({
              id: plan.id,
              name: redactMcpText(plan.name, 160),
              siteCount: new Set(plan.solutions.map((item) => item.siteId)).size,
              default: plan.id === stored.defaultSolutionId,
            })),
        ],
      };
    },
  );
}
