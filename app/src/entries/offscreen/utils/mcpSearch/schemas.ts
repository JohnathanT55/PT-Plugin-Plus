import type PQueue from "p-queue";
import { EResultParseStatus } from "../../../../packages/site/types/base.ts";
import { ETorrentStatus } from "../../../../packages/site/types/torrent.ts";
import type { ISiteMetadata } from "@ptd/site";
import { normalizeMovieExternalIds, type IMovieSearchIdentity } from "../../../../packages/social/movieEntity.ts";
import type { ISocialMovieSuggestion } from "../../../../packages/social/movieSuggestions.ts";
import type { ISocialRecommendationItem } from "../../../../packages/social/recommendations.ts";
import { redactMcpText } from "../../../shared/mcpRedaction.ts";
import type { IMcpCapabilityDescriptor, IMcpToolRequest, TMcpCapabilityName } from "../../../shared/mcpBridge.ts";
import type { IMcpSearchViewPatch, IMcpSearchViewTarget } from "../../../shared/mcpSearchView.ts";
import {
  matchesSearchFilters,
  SEARCH_STATUSES,
  sortSearchRows,
  type SearchFilters,
  type SearchSort,
} from "../../../shared/searchView.ts";
import type { McpConfirmationStore } from "../mcpConfirmation.ts";

export type JsonObject = Record<string, unknown>;
export type SearchStatus = "running" | "completed" | "partial" | "failed" | "cancelled";

export interface SearchJob {
  jobId: string;
  keyword: string;
  solutionId: string;
  status: SearchStatus;
  movieIdentity?: IMovieSearchIdentity;
  createdAt: number;
  expiresAt: number;
  completedEntries: number;
  totalEntries: number;
  results: JsonObject[];
  internalResults: Array<{ raw: JsonObject; siteId: string; entryId: string }>;
  entries: Array<{ siteId: string; entryId: string; settings: JsonObject }>;
  failures: JsonObject[];
  seen: Set<string>;
  filters: SearchFilters;
  sort: SearchSort;
  truncated: boolean;
  queue: PQueue;
  startedEntries: number;
}

export interface SearchOptions {
  now?: () => number;
  createId?: () => string;
  readSite?: (id: string) => Promise<ISiteMetadata>;
  ttlMs?: number;
  maxJobs?: number;
  maxResults?: number;
  /** Maximum rows handed to the options page during search.present. */
  maxPresentationResults?: number;
  requestTimeoutMs?: number;
  confirmationStore?: McpConfirmationStore;
  view?: {
    resolve(input: { instanceId?: string; jobId?: string }):
      | { status: "found"; target: IMcpSearchViewTarget }
      | { status: "not_open" | "ambiguous" | "conflict" };
    apply(
      target: IMcpSearchViewTarget,
      patch: IMcpSearchViewPatch,
    ): Promise<{
      status: "applied" | "not_open" | "conflict" | "timeout";
      state?: import("../../../shared/mcpPageState.ts").IMcpPageState;
      instanceId?: string;
    }>;
  };
}

export type SearchRegisterFn = (
  id: string,
  kind: "query" | "action",
  description: string,
  inputSchema: JsonObject,
  handler: (input: unknown, request?: IMcpToolRequest) => Promise<unknown>,
  confirmation?: "none" | "required",
) => void;

export const objectSchema = (properties: JsonObject, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const stringSchema = { type: "string", minLength: 1, maxLength: 240 };
export const siteIdsSchema = { type: "array", items: { type: "string", minLength: 1, maxLength: 120 }, maxItems: 50 };
export const idSchema = { type: "string", minLength: 1, maxLength: 100 };

export const filtersSchema = objectSchema({
  ...Object.fromEntries(
    ["text", "excludeText", "resolution", "source", "codec", "subtitle", "year", "season"].map((key) => [
      key,
      stringSchema,
    ]),
  ),
  minSeeders: { type: "number", minimum: 0 },
  maxSeeders: { type: "number", minimum: 0 },
  minLeechers: { type: "number", minimum: 0 },
  maxLeechers: { type: "number", minimum: 0 },
  minCompleted: { type: "number", minimum: 0 },
  maxCompleted: { type: "number", minimum: 0 },
  minTime: { type: "integer", minimum: 0 },
  maxTime: { type: "integer", minimum: 0 },
  minSize: { type: "number", minimum: 0 },
  maxSize: { type: "number", minimum: 0 },
  siteIds: siteIdsSchema,
  statuses: { type: "array", items: { type: "string", enum: [...SEARCH_STATUSES] }, maxItems: SEARCH_STATUSES.length },
  tags: { type: "array", items: { type: "string", minLength: 1, maxLength: 100 }, maxItems: 30 },
});

export const sortSchema = objectSchema(
  {
    field: {
      type: "string",
      enum: ["title", "site", "category", "size", "seeders", "leechers", "completed", "comments", "time"],
    },
    direction: { type: "string", enum: ["asc", "desc"] },
  },
  ["field", "direction"],
);

export function record(input: unknown, keys: string[]): JsonObject {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected an object");
  if (Object.keys(input).some((key) => !keys.includes(key))) throw new Error("Unsupported input field");
  return input as JsonObject;
}

export function text(value: unknown, max = 240, required = false): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("Invalid text value");
  return value.trim();
}

export function sites(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 50) throw new Error("Invalid siteIds");
  return [...new Set(value.map((item) => text(item, 120, true)!))];
}

export function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error("Invalid numeric range");
  }
  return value;
}

export function filters(value: unknown): SearchFilters {
  const input = record(value, [
    "text",
    "excludeText",
    "resolution",
    "source",
    "codec",
    "subtitle",
    "year",
    "season",
    "minSeeders",
    "maxSeeders",
    "minLeechers",
    "maxLeechers",
    "minCompleted",
    "maxCompleted",
    "minTime",
    "maxTime",
    "minSize",
    "maxSize",
    "siteIds",
    "statuses",
    "tags",
  ]);
  const result: SearchFilters = {};
  for (const key of ["text", "excludeText", "resolution", "source", "codec", "subtitle", "year", "season"] as const) {
    if (input[key] !== undefined) result[key] = text(input[key]);
  }
  for (const key of [
    "minSeeders",
    "maxSeeders",
    "minLeechers",
    "maxLeechers",
    "minCompleted",
    "maxCompleted",
    "minTime",
    "maxTime",
    "minSize",
    "maxSize",
  ] as const) {
    if (input[key] !== undefined) {
      if (
        typeof input[key] !== "number" ||
        !Number.isFinite(input[key]) ||
        input[key] < 0 ||
        (["minTime", "maxTime"].includes(key) && !Number.isInteger(input[key]))
      ) {
        throw new Error("Invalid filter range");
      }
      result[key] = input[key];
    }
  }
  for (const [min, max, label] of [
    ["minSeeders", "maxSeeders", "seeders"],
    ["minLeechers", "maxLeechers", "leechers"],
    ["minCompleted", "maxCompleted", "completed"],
    ["minTime", "maxTime", "time"],
    ["minSize", "maxSize", "size"],
  ] as const) {
    if (result[min] !== undefined && result[max] !== undefined && result[min]! > result[max]!) {
      throw new Error(`Minimum ${label} exceeds maximum ${label}`);
    }
  }
  if (input.siteIds !== undefined) result.siteIds = sites(input.siteIds);
  for (const key of ["statuses", "tags"] as const) {
    if (input[key] !== undefined) {
      if (!Array.isArray(input[key])) throw new Error(`Invalid ${key}`);
      const allowed = key === "statuses" ? (SEARCH_STATUSES as readonly string[]) : undefined;
      const limit = key === "statuses" ? SEARCH_STATUSES.length : 30;
      if (input[key].length > limit) throw new Error(`Invalid ${key}`);
      const values = [...new Set(input[key].map((item: unknown) => text(item, key === "tags" ? 100 : 32, true)!))];
      if (allowed && values.some((item) => !allowed.includes(item))) throw new Error("Invalid statuses");
      if (values.length) result[key] = values as never;
    }
  }
  return result;
}

export function sort(value: unknown): SearchSort {
  if (value === undefined) return { field: "seeders", direction: "desc" };
  const input = record(value, ["field", "direction"]);
  if (
    !["title", "site", "category", "size", "seeders", "leechers", "completed", "comments", "time"].includes(
      String(input.field),
    ) ||
    !["asc", "desc"].includes(String(input.direction))
  ) {
    throw new Error("Invalid sort");
  }
  return input as SearchSort;
}

export const matches = (item: JsonObject, filter: SearchFilters) => matchesSearchFilters(item, filter);

export function publicTorrent(raw: JsonObject, siteId: string, resultRef: string): JsonObject {
  const result: JsonObject = { resultRef, site: siteId };
  for (const key of ["id", "title", "subTitle", "category", "status", "ext_imdb", "ext_douban"]) {
    if (typeof raw[key] === "string") {
      result[key] = redactMcpText(raw[key], key === "title" || key === "subTitle" ? 500 : 120);
    } else if (typeof raw[key] === "number" && Number.isFinite(raw[key])) {
      result[key] = raw[key];
    }
  }
  for (const key of ["time", "size", "seeders", "leechers", "completed", "comments", "progress"]) {
    if (typeof raw[key] === "number" && Number.isFinite(raw[key])) result[key] = raw[key];
  }
  if (Array.isArray(raw.tags)) {
    result.tags = raw.tags
      .slice(0, 12)
      .map((tag) => (typeof tag === "string" ? tag : tag?.name))
      .filter((tag): tag is string => typeof tag === "string")
      .map((tag) => redactMcpText(tag, 60));
  }
  return result;
}

export function safeMovie(item: ISocialMovieSuggestion, candidateRef?: string): JsonObject {
  return {
    ...(candidateRef ? { candidateRef } : {}),
    site: item.site,
    id: item.id,
    title: redactMcpText(item.title, 500),
    originalTitle: item.originalTitle ? redactMcpText(item.originalTitle, 500) : undefined,
    year: item.year ? redactMcpText(item.year, 16) : undefined,
    imdbId: normalizeMovieExternalIds({ imdb: item.imdbId }).imdb,
    searchTerm: redactMcpText(item.searchTerm, 240),
    ratingScore: item.ratingScore,
    ratingCount: item.ratingCount,
  };
}

export function safeRecommendation(item: ISocialRecommendationItem): JsonObject {
  return {
    id: redactMcpText(item.id, 120),
    site: item.site,
    category: item.category,
    title: redactMcpText(item.title, 500),
    titles: item.titles.slice(0, 10).map((title) => redactMcpText(title, 300)),
    year: item.releaseYear ? redactMcpText(item.releaseYear, 16) : undefined,
    region: item.region ? redactMcpText(item.region, 80) : undefined,
    genres: item.genres?.slice(0, 20).map((genre) => redactMcpText(genre, 80)),
    ratingScore: item.ratingScore,
    ratingCount: item.ratingCount,
    summary: item.summary ? redactMcpText(item.summary, 500) : undefined,
  };
}

export function snapshotProjection(job: SearchJob, completedAt: number): { data: JsonObject; fingerprint: string } {
  const searchResult = sortSearchRows(
    job.internalResults
      .map(({ raw, siteId, entryId }): JsonObject => {
        const torrent = { ...raw };
        // These fields are MCP transport identifiers, not PTPP torrent data.
        delete torrent.resultRef;
        delete torrent.jobId;
        delete torrent.mcpJobId;
        delete torrent.mcpResultRef;
        return {
          ...torrent,
          site: siteId,
          uniqueId: `${siteId}-${raw.id ?? raw.title}`,
          solutionId: entryId,
          solutionKey: `${siteId}|$|${entryId}`,
          status: raw.status ?? ETorrentStatus.unknown,
        };
      })
      .filter((item) => matches(item, job.filters)),
    job.sort,
  );

  const searchPlan: Record<string, Record<string, unknown>> = {};
  for (const entry of job.entries) {
    const key = `${entry.siteId}|$|${entry.entryId}`;
    const count = searchResult.filter((item) => item.site === entry.siteId && item.solutionId === entry.entryId).length;
    const failure = job.failures.find((item) => item.siteId === entry.siteId && item.entryId === entry.entryId);
    searchPlan[key] = {
      siteId: entry.siteId,
      searchEntryName: entry.entryId,
      searchEntry: entry.settings,
      status: failure
        ? (EResultParseStatus[failure.status as keyof typeof EResultParseStatus] ?? EResultParseStatus.unknownError)
        : count
          ? EResultParseStatus.success
          : EResultParseStatus.noResults,
      count,
      ...(failure?.message ? { statusMsg: failure.message } : {}),
    };
  }

  return {
    data: {
      isSearching: false,
      startAt: job.createdAt,
      endAt: completedAt,
      searchKey: job.keyword,
      searchPlanKey: job.solutionId,
      searchPlan,
      searchResult,
    },
    fingerprint: JSON.stringify({
      resultIds: searchResult.map((item) => item.uniqueId),
      filters: job.filters,
      sort: job.sort,
    }),
  };
}

export type { IMcpCapabilityDescriptor, TMcpCapabilityName };
