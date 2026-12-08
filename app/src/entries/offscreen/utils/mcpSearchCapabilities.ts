import PQueue from "p-queue";
import { EResultParseStatus } from "../../../packages/site/types/base.ts";
import { ETorrentStatus } from "../../../packages/site/types/torrent.ts";
import type { ISiteMetadata } from "@ptd/site";
import { createMovieIdentityFromSuggestion, normalizeMovieExternalIds, parseDirectMovieIdentity } from "../../../packages/social/movieEntity.ts";
import type { IMovieSearchIdentity, TMovieProviderName } from "../../../packages/social/movieEntity.ts";
import type { ISocialMovieSuggestion } from "../../../packages/social/movieSuggestions.ts";
import type { ISocialRecommendationItem, TSocialRecommendationCategory } from "../../../packages/social/recommendations.ts";
import { redactMcpText } from "../../shared/mcpRedaction.ts";
import { resolveSearchSolution } from "../../shared/searchPlan.ts";
import { resolveSiteDownloadTarget } from "../../shared/downloadTarget.ts";
import { digestRevision, getReseedTargetRevision } from "../../shared/reseedRevision.ts";
import type { IDownloadTorrentOption } from "../../shared/types.ts";
import type { IKeepUploadTask } from "../../shared/types.ts";
import type { ITorrentInfoForVerification } from "../../messages.ts";
import type { IMcpCapabilityDescriptor, IMcpSearchPresentationPayload, TMcpCapabilityName } from "../../shared/mcpBridge.ts";
import type { IMetadataPiniaStorageSchema } from "../../shared/types.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { confirmationFingerprint, McpConfirmationStore } from "./mcpConfirmation.ts";
import { matchesSearchFilters, sortSearchRows, normalizeSearchColumns, SEARCH_STATUSES, SEARCH_COLUMNS, SEARCH_PAGE_SIZES, type SearchFilters, type SearchSort } from "../../shared/searchView.ts";
import type { IMcpSearchViewTarget, IMcpSearchViewPatch } from "../../shared/mcpSearchView.ts";

type JsonObject = Record<string, unknown>;
type SearchStatus = "running" | "completed" | "partial" | "failed" | "cancelled";
interface SearchJob {
  jobId: string; keyword: string; solutionId: string; status: SearchStatus;
  movieIdentity?: IMovieSearchIdentity;
  createdAt: number; expiresAt: number; completedEntries: number; totalEntries: number;
  results: JsonObject[]; internalResults: Array<{ raw: JsonObject; siteId: string; entryId: string }>;
  entries: Array<{ siteId: string; entryId: string; settings: JsonObject }>;
  failures: JsonObject[]; seen: Set<string>; filters: SearchFilters; sort: SearchSort;
  truncated: boolean; queue: PQueue; startedEntries: number;
}
interface SearchOptions {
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
    resolve(input: { instanceId?: string; jobId?: string }): { status: "found"; target: IMcpSearchViewTarget } | { status: "not_open" | "ambiguous" | "conflict" };
    apply(target: IMcpSearchViewTarget, patch: IMcpSearchViewPatch): Promise<{ status: "applied" | "not_open" | "conflict" | "timeout"; state?: import("../../shared/mcpPageState.ts").IMcpPageState; instanceId?: string }>;
  };
}

const objectSchema = (properties: JsonObject, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const stringSchema = { type: "string", minLength: 1, maxLength: 240 };
const siteIdsSchema = { type: "array", items: { type: "string", minLength: 1, maxLength: 120 }, maxItems: 50 };
const filtersSchema = objectSchema({
  ...Object.fromEntries(["text", "excludeText", "resolution", "source", "codec", "subtitle", "year", "season"].map((key) => [key, stringSchema])),
  minSeeders: { type: "number", minimum: 0 }, maxSeeders: { type: "number", minimum: 0 },
  minLeechers: { type: "number", minimum: 0 }, maxLeechers: { type: "number", minimum: 0 },
  minCompleted: { type: "number", minimum: 0 }, maxCompleted: { type: "number", minimum: 0 },
  minTime: { type: "integer", minimum: 0 }, maxTime: { type: "integer", minimum: 0 },
  minSize: { type: "number", minimum: 0 }, maxSize: { type: "number", minimum: 0 }, siteIds: siteIdsSchema,
  statuses: { type: "array", items: { type: "string", enum: [...SEARCH_STATUSES] }, maxItems: SEARCH_STATUSES.length },
  tags: { type: "array", items: { type: "string", minLength: 1, maxLength: 100 }, maxItems: 30 },
});
const sortSchema = objectSchema({ field: { type: "string", enum: ["title", "site", "category", "size", "seeders", "leechers", "completed", "comments", "time"] }, direction: { type: "string", enum: ["asc", "desc"] } }, ["field", "direction"]);
const idSchema = { type: "string", minLength: 1, maxLength: 100 };

function record(input: unknown, keys: string[]): JsonObject {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected an object");
  if (Object.keys(input).some((key) => !keys.includes(key))) throw new Error("Unsupported input field");
  return input as JsonObject;
}
function text(value: unknown, max = 240, required = false): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("Invalid text value");
  return value.trim();
}
function sites(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 50) throw new Error("Invalid siteIds");
  return [...new Set(value.map((item) => text(item, 120, true)!))];
}
function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error("Invalid numeric range");
  return value;
}
function filters(value: unknown): SearchFilters {
  const input = record(value, ["text", "excludeText", "resolution", "source", "codec", "subtitle", "year", "season", "minSeeders", "maxSeeders", "minLeechers", "maxLeechers", "minCompleted", "maxCompleted", "minTime", "maxTime", "minSize", "maxSize", "siteIds", "statuses", "tags"]);
  const result: SearchFilters = {};
  for (const key of ["text", "excludeText", "resolution", "source", "codec", "subtitle", "year", "season"] as const) {
    if (input[key] !== undefined) result[key] = text(input[key]);
  }
  for (const key of ["minSeeders", "maxSeeders", "minLeechers", "maxLeechers", "minCompleted", "maxCompleted", "minTime", "maxTime", "minSize", "maxSize"] as const) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== "number" || !Number.isFinite(input[key]) || input[key] < 0 || (["minTime", "maxTime"].includes(key) && !Number.isInteger(input[key]))) throw new Error("Invalid filter range");
      result[key] = input[key];
    }
  }
  for (const [min, max, label] of [["minSeeders", "maxSeeders", "seeders"], ["minLeechers", "maxLeechers", "leechers"], ["minCompleted", "maxCompleted", "completed"], ["minTime", "maxTime", "time"], ["minSize", "maxSize", "size"]] as const) {
    if (result[min] !== undefined && result[max] !== undefined && result[min]! > result[max]!) throw new Error(`Minimum ${label} exceeds maximum ${label}`);
  }
  if (input.siteIds !== undefined) result.siteIds = sites(input.siteIds);
  for (const key of ["statuses", "tags"] as const) {
    if (input[key] !== undefined) {
      if (!Array.isArray(input[key])) throw new Error(`Invalid ${key}`);
      const allowed = key === "statuses" ? SEARCH_STATUSES as readonly string[] : undefined;
      const limit = key === "statuses" ? SEARCH_STATUSES.length : 30;
      if (input[key].length > limit) throw new Error(`Invalid ${key}`);
      const values = [...new Set(input[key].map((item: unknown) => text(item, key === "tags" ? 100 : 32, true)!))];
      if (allowed && values.some((item) => !allowed.includes(item))) throw new Error("Invalid statuses");
      if (values.length) result[key] = values as never;
    }
  }
  return result;
}
function sort(value: unknown): SearchSort {
  if (value === undefined) return { field: "seeders", direction: "desc" };
  const input = record(value, ["field", "direction"]);
  if (!["title", "site", "category", "size", "seeders", "leechers", "completed", "comments", "time"].includes(String(input.field)) || !["asc", "desc"].includes(String(input.direction))) throw new Error("Invalid sort");
  return input as SearchSort;
}
const matches = (item: JsonObject, filter: SearchFilters) => matchesSearchFilters(item, filter);
function publicTorrent(raw: JsonObject, siteId: string, resultRef: string): JsonObject {
  const result: JsonObject = { resultRef, site: siteId };
  for (const key of ["id", "title", "subTitle", "category", "status", "ext_imdb", "ext_douban"]) {
    if (typeof raw[key] === "string") result[key] = redactMcpText(raw[key], key === "title" || key === "subTitle" ? 500 : 120);
    else if (typeof raw[key] === "number" && Number.isFinite(raw[key])) result[key] = raw[key];
  }
  for (const key of ["time", "size", "seeders", "leechers", "completed", "comments", "progress"]) {
    if (typeof raw[key] === "number" && Number.isFinite(raw[key])) result[key] = raw[key];
  }
  if (Array.isArray(raw.tags)) result.tags = raw.tags.slice(0, 12).map((tag) => typeof tag === "string" ? tag : tag?.name).filter((tag): tag is string => typeof tag === "string").map((tag) => redactMcpText(tag, 60));
  return result;
}
function safeMovie(item: ISocialMovieSuggestion, candidateRef?: string): JsonObject {
  return {
    ...(candidateRef ? { candidateRef } : {}), site: item.site, id: item.id,
    title: redactMcpText(item.title, 500), originalTitle: item.originalTitle ? redactMcpText(item.originalTitle, 500) : undefined,
    year: item.year ? redactMcpText(item.year, 16) : undefined, imdbId: normalizeMovieExternalIds({ imdb: item.imdbId }).imdb,
    searchTerm: redactMcpText(item.searchTerm, 240),
    ratingScore: item.ratingScore, ratingCount: item.ratingCount,
  };
}
function safeRecommendation(item: ISocialRecommendationItem): JsonObject {
  return {
    id: redactMcpText(item.id, 120), site: item.site, category: item.category,
    title: redactMcpText(item.title, 500),
    titles: item.titles.slice(0, 10).map((title) => redactMcpText(title, 300)),
    year: item.releaseYear ? redactMcpText(item.releaseYear, 16) : undefined,
    region: item.region ? redactMcpText(item.region, 80) : undefined,
    genres: item.genres?.slice(0, 20).map((genre) => redactMcpText(genre, 80)),
    ratingScore: item.ratingScore, ratingCount: item.ratingCount,
    summary: item.summary ? redactMcpText(item.summary, 500) : undefined,
  };
}

function snapshotProjection(job: SearchJob, completedAt: number): { data: JsonObject; fingerprint: string } {
  const searchResult = sortSearchRows(job.internalResults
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
    .filter((item) => matches(item, job.filters)), job.sort);

  const searchPlan: Record<string, Record<string, unknown>> = {};
  for (const entry of job.entries) {
    const key = `${entry.siteId}|$|${entry.entryId}`;
    const count = searchResult.filter((item) => item.site === entry.siteId && item.solutionId === entry.entryId).length;
    const failure = job.failures.find((item) => item.siteId === entry.siteId && item.entryId === entry.entryId);
    searchPlan[key] = {
      siteId: entry.siteId,
      searchEntryName: entry.entryId,
      searchEntry: entry.settings,
      status: failure ? (EResultParseStatus[failure.status as keyof typeof EResultParseStatus] ?? EResultParseStatus.unknownError) : count ? EResultParseStatus.success : EResultParseStatus.noResults,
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
    fingerprint: JSON.stringify({ resultIds: searchResult.map((item) => item.uniqueId), filters: job.filters, sort: job.sort }),
  };
}

/** Structured search operations using the same plans, queue library and site message as the UI. */
export function createMcpSearchCapabilities(sendMessage: TMcpMessage, options: SearchOptions = {}): IMcpBusinessRegistry {
  const now = options.now ?? Date.now;
  const createId = options.createId ?? (() => crypto.randomUUID());
  const readSite = options.readSite ?? (async (id: string) => (await import("@ptd/site")).getDefinedSiteMetadata(id));
  const jobs = new Map<string, SearchJob>();
  const candidates = new Map<string, { item: ISocialMovieSuggestion; expiresAt: number }>();
  const ttl = options.ttlMs ?? 30 * 60_000;
  const maxJobs = options.maxJobs ?? 8;
  const maxResults = options.maxResults ?? 2_000;
  const maxPresentationResults = options.maxPresentationResults ?? 500;
  const presentations = new Map<string, { jobId: string; filters: SearchFilters; sort: SearchSort; createdAt: number; expiresAt: number }>();
  // One request queue across all assistant jobs: starting another conversation
  // must not multiply the user's configured per-site request concurrency.
  const requestQueue = new PQueue({ concurrency: 3 });
  let expirationTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingSnapshotPlans = new Map<string, string>();
  const pendingReseedPlans = new Map<string, { fingerprint: string; task: IKeepUploadTask; expiresAt: number }>();
  const handlers = new Map<TMcpCapabilityName, (input: unknown) => Promise<unknown>>();
  const descriptors: IMcpCapabilityDescriptor[] = [];
  const register = (id: string, kind: "query" | "action", description: string, inputSchema: JsonObject, handler: (input: unknown, request?: import("../../shared/mcpBridge.ts").IMcpToolRequest) => Promise<unknown>, confirmation: "none" | "required" = "none") => {
    descriptors.push({ id: id as TMcpCapabilityName, kind, description, version: 1, sensitivity: "account", confirmation, inputSchema, outputSchema: { type: "object" }, maxResultBytes: 262_144 });
    handlers.set(id as TMcpCapabilityName, handler);
  };
  function prune() {
    for (const [id, job] of jobs) if (job.expiresAt <= now()) { job.status = "cancelled"; job.queue.clear(); jobs.delete(id); }
    for (const [id, candidate] of candidates) if (candidate.expiresAt <= now()) candidates.delete(id);
    for (const [id, presentation] of presentations) if (presentation.expiresAt <= now()) presentations.delete(id);
    for (const [id, plan] of pendingReseedPlans) if (plan.expiresAt <= now()) pendingReseedPlans.delete(id);
  }
  function scheduleExpiry() {
    if (expirationTimer) clearTimeout(expirationTimer);
    const expiryDates = [...jobs.values(), ...candidates.values(), ...presentations.values(), ...pendingReseedPlans.values()].map((value) => value.expiresAt);
    if (!expiryDates.length) return;
    expirationTimer = setTimeout(() => { prune(); scheduleExpiry(); }, Math.max(1, Math.min(...expiryDates) - now()));
    // Browser timers need no special handling; deterministic Node tests should
    // not be held open merely by a cache-expiration timer.
    if (typeof expirationTimer === "object" && "unref" in expirationTimer) expirationTimer.unref();
  }
  function jobById(value: unknown) {
    prune();
    const id = text(value, 100, true)!;
    const job = jobs.get(id);
    if (!job) throw new Error("Search job expired or not found; start a new search");
    return job;
  }
  function summary(job: SearchJob) {
    return { jobId: job.jobId, keyword: job.keyword, solutionId: job.solutionId, status: job.status, createdAt: job.createdAt, expiresAt: job.expiresAt,
      resultCount: job.results.length, totalEntries: job.totalEntries, completedEntries: job.completedEntries, failureCount: job.failures.length,
      paused: job.queue.isPaused,
      filters: job.filters, sort: job.sort, truncated: job.truncated, jobTruncated: job.truncated };
  }
  function presentationPayload(job: SearchJob, filter: SearchFilters, order: SearchSort, presentationId = ""): IMcpSearchPresentationPayload {
    const sorted = job.internalResults
      .map((entry, index) => ({
        raw: {
          ...entry.raw,
          site: entry.siteId,
          uniqueId: `${entry.siteId}-${entry.raw.id ?? entry.raw.title}`,
          solutionId: entry.entryId,
          solutionKey: `${entry.siteId}|$|${entry.entryId}`,
          status: entry.raw.status ?? ETorrentStatus.unknown,
          resultRef: `${job.jobId}:${index + 1}`,
        } as JsonObject & { resultRef: string },
        sortRow: { ...entry.raw, site: entry.siteId, status: entry.raw.status ?? ETorrentStatus.unknown },
        index,
      }))
      .filter(({ sortRow }) => matches(sortRow, filter));
    const ordered = sortSearchRows(sorted.map(({ raw, sortRow, index }) => ({ ...sortRow, raw, index })), order);
    const bounded = ordered.slice(0, maxPresentationResults).map(({ raw }) => raw);
    const searchPlan: Record<string, Record<string, unknown>> = {};
    for (const entry of job.entries) {
      const key = `${entry.siteId}|$|${entry.entryId}`;
      const count = job.internalResults.filter((item) => item.siteId === entry.siteId && item.entryId === entry.entryId).length;
      const failure = job.failures.find((item) => item.siteId === entry.siteId && item.entryId === entry.entryId);
      searchPlan[key] = {
        siteId: entry.siteId,
        searchEntryName: entry.entryId,
        searchEntry: entry.settings,
        status: failure ? (EResultParseStatus[failure.status as keyof typeof EResultParseStatus] ?? EResultParseStatus.unknownError) : count ? EResultParseStatus.success : EResultParseStatus.noResults,
        count,
        ...(failure?.message ? { statusMsg: failure.message } : {}),
      };
    }
    return {
      presentationId, jobId: job.jobId, keyword: job.keyword, solutionId: job.solutionId, createdAt: job.createdAt,
      ...(job.movieIdentity ? { movieIdentity: job.movieIdentity } : {}),
      filters: filter, sort: order, totalResults: ordered.length, presentationTruncated: ordered.length > maxPresentationResults,
      jobTruncated: job.truncated, searchResult: bounded, searchPlan, failures: job.failures,
    };
  }
  const metadata = async () => (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;

  type DownloadInput = {
    jobId: string;
    resultRefs: string[];
    downloaderId?: string;
    savePath?: string;
    label?: string;
    autoStart?: boolean;
    intervalSeconds: number;
  };
  type DownloadPlan = {
    input: DownloadInput;
    items: IDownloadTorrentOption[];
    summary: JsonObject;
    missingRefs: string[];
    failures: Array<{ resultRef: string; reason: string }>;
    fingerprint: string;
  };
  const parseDownloadInput = (raw: unknown): DownloadInput => {
    const value = record(raw, ["jobId", "resultRefs", "downloaderId", "savePath", "label", "autoStart", "intervalSeconds"]);
    const jobId = text(value.jobId, 100, true)!;
    if (!Array.isArray(value.resultRefs) || value.resultRefs.length < 1 || value.resultRefs.length > 100) throw new Error("resultRefs must contain 1 to 100 items");
    const resultRefs = [...new Set(value.resultRefs.map((item) => text(item, 160, true)!))];
    const downloaderId = value.downloaderId === undefined ? undefined : text(value.downloaderId, 160, true);
    const savePath = value.savePath === undefined ? undefined : text(value.savePath, 500);
    const label = value.label === undefined ? undefined : text(value.label, 200);
    const autoStart = value.autoStart === undefined ? undefined : value.autoStart;
    if (autoStart !== undefined && typeof autoStart !== "boolean") throw new Error("autoStart must be boolean");
    const intervalSeconds = integer(value.intervalSeconds, 0, 0, 86_400);
    return { jobId, resultRefs, ...(downloaderId ? { downloaderId } : {}), ...(savePath !== undefined ? { savePath } : {}), ...(label !== undefined ? { label } : {}), ...(autoStart !== undefined ? { autoStart } : {}), intervalSeconds };
  };
  const byteSize = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
  const buildDownloadPlan = async (raw: unknown): Promise<DownloadPlan> => {
    const input = parseDownloadInput(raw);
    const job = jobById(input.jobId);
    const missingRefs: string[] = [];
    const failures: Array<{ resultRef: string; reason: string }> = [];
    const selected: Array<{ resultRef: string; entry: { raw: JsonObject; siteId: string; entryId: string } }> = [];
    const selectedKeys = new Set<string>();
    for (const resultRef of input.resultRefs) {
      const match = /^([^:]+):(\d+)$/.exec(resultRef);
      const index = match?.[1] === job.jobId ? Number(match[2]) - 1 : -1;
      const entry = index >= 0 ? job.internalResults[index] : undefined;
      if (!entry || !Number.isInteger(index) || index < 0) { missingRefs.push(resultRef); continue; }
      const key = `${entry.siteId}:${entry.entryId}:${index}`;
      if (selectedKeys.has(key)) continue;
      selectedKeys.add(key);
      selected.push({ resultRef, entry });
    }
    const stored = await metadata();
    const items: IDownloadTorrentOption[] = [];
    const targetFingerprintParts: unknown[] = [];
    const targetGroups = new Map<string, { downloaderId: string; source: string; reason: string; count: number; directoryConfigured: boolean }>();
    for (const selectedItem of selected) {
      const { resultRef, entry } = selectedItem;
      let target: { downloaderId?: string; savePath: string; label: string; autoStart: boolean; source: string; reason: string; requiresSelection: boolean };
      if (input.downloaderId === "local") {
        target = { downloaderId: "local", savePath: "", label: "", autoStart: true, source: "manual", reason: "manual-selection", requiresSelection: false };
      } else {
        target = resolveSiteDownloadTarget(stored, entry.siteId, input.downloaderId as any);
      }
      if (!target.downloaderId || target.requiresSelection) {
        failures.push({ resultRef, reason: target.reason || "target_selection_required" });
        continue;
      }
      const addTorrentOptions = {
        addAtPaused: !(input.autoStart ?? target.autoStart),
        savePath: input.savePath ?? target.savePath ?? "",
        ...(input.label !== undefined ? { label: input.label } : (target.label ? { label: target.label } : {})),
        ...(stored.downloaders[target.downloaderId]?.advanceAddTorrentOptions
          ? { advanceAddTorrentOptions: structuredClone(stored.downloaders[target.downloaderId].advanceAddTorrentOptions) }
          : {}),
      };
      items.push({ torrent: { ...entry.raw, site: entry.siteId }, downloaderId: target.downloaderId, addTorrentOptions });
      targetFingerprintParts.push([resultRef, target.downloaderId, target.source, addTorrentOptions]);
      const groupKey = `${target.downloaderId}|${target.source}|${target.reason}|${Boolean(addTorrentOptions.savePath)}`;
      const group = targetGroups.get(groupKey) ?? { downloaderId: target.downloaderId, source: target.source, reason: target.reason, count: 0, directoryConfigured: Boolean(addTorrentOptions.savePath) };
      group.count++;
      targetGroups.set(groupKey, group);
    }
    const failedRefs = new Set(failures.map((failure) => failure.resultRef));
    const totalBytes = selected.filter(({ resultRef }) => !failedRefs.has(resultRef)).reduce((sum, { entry }) => sum + byteSize(entry.raw.size), 0);
    const targetSummary = [...targetGroups.values()];
    return { input, items, missingRefs, failures, fingerprint: confirmationFingerprint(targetFingerprintParts), summary: { count: items.length, totalBytes, missingRefs: missingRefs.length, failures: failures.length, targets: targetSummary, intervalSeconds: input.intervalSeconds } };
  };
  const executeDownloadPlan = async (plan: DownloadPlan) => {
    if (plan.missingRefs.length || plan.failures.length) return { status: "partial" as const, queued: 0, missingRefs: plan.missingRefs, failures: plan.failures };
    if (!plan.items.length) return { status: "not_found" as const, queued: 0 };
    const result = await sendMessage("executePtpCommand", {
      command: "downloads.submit",
      input: { items: plan.items, intervalSeconds: plan.input.intervalSeconds, background: true },
      source: "mcp",
    }) as { status?: string; batchId?: string; totalCount?: number } | undefined;
    if (result?.status !== "queued" || !result.batchId) throw new Error("Download batch was not queued");
    const totalCount = result.totalCount ?? plan.items.length;
    return { status: "queued" as const, batchId: result.batchId, totalCount, queued: totalCount, targets: plan.summary.targets };
  };
  const pendingDownloadPlans = new Map<string, string>();
  const snapshotSchema = objectSchema({
    jobId: idSchema,
    name: { type: "string", minLength: 1, maxLength: 240 },
  }, ["jobId", "name"]);
  register("ptpp.snapshots.create", "action", "将已完成的搜索结果保存为搜索快照；会在 PTPP 中请求确认，且不会向 MCP 返回种子链接。", snapshotSchema, async (input, request) => {
    prune();
    const value = record(input, ["jobId", "name"]);
    const job = jobById(value.jobId);
    const name = text(value.name, 240, true)!;
    if (job.status === "running") throw new Error("Search is still running; wait for it to finish before saving a snapshot");
    if (job.status !== "completed" && job.status !== "partial") throw new Error("Only completed or partially completed searches can be saved as a snapshot");
    if (!job.internalResults.length) throw new Error("Cannot save an empty search as a snapshot");
    const projection = snapshotProjection(job, now());
    const projectedResults = projection.data.searchResult as JsonObject[];
    if (!projectedResults.length) throw new Error("Cannot save an empty filtered search as a snapshot");

    const capability = "ptpp.snapshots.create" as TMcpCapabilityName;
    const confirmationInput = { jobId: job.jobId, name };
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? options.confirmationStore?.consume(token, capability, confirmationInput) : undefined;
    if (!approved) {
      const pending = options.confirmationStore?.create(capability, confirmationInput, `保存 ${projectedResults.length} 个搜索结果为快照`, [
        { path: "name", before: undefined, after: name },
        { path: "recordCount", before: 0, after: projectedResults.length },
      ]);
      if (!pending) throw new Error("confirmation store unavailable");
      pendingSnapshotPlans.set(pending.confirmationId, projection.fingerprint);
      while (pendingSnapshotPlans.size > 50) pendingSnapshotPlans.delete(pendingSnapshotPlans.keys().next().value!);
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, requiresConfirmation: true };
    }
    const expectedFingerprint = pendingSnapshotPlans.get(approved.confirmationId);
    pendingSnapshotPlans.delete(approved.confirmationId);
    if (expectedFingerprint !== projection.fingerprint) {
      return { status: "conflict", message: "搜索筛选或排序在确认后发生变化，请重新确认快照内容。", recordCount: projectedResults.length };
    }

    // The raw result rows are persisted only after the one-time approval.
    // Torrent links and request metadata remain inside PTPP extension storage.
    const snapshotId = createId();
    const saved = await sendMessage("executePtpCommand", {
      command: "snapshots.create",
      input: {
        snapshotId,
        name,
        data: projection.data,
      },
      source: "mcp",
    }) as { status?: string; createdAt?: number; recordCount?: number } | undefined;
    if (saved?.status !== "executed") throw new Error("Search snapshot was not saved");
    return { status: "executed", snapshot: { id: snapshotId, name, createdAt: saved.createdAt ?? now(), recordCount: saved.recordCount ?? projectedResults.length } };
  }, "required");
  const downloadSchema = objectSchema({
    jobId: idSchema,
    resultRefs: { type: "array", items: idSchema, minItems: 1, maxItems: 100 },
    downloaderId: { type: "string", minLength: 1, maxLength: 160 },
    savePath: { type: "string", maxLength: 500 },
    label: { type: "string", maxLength: 200 },
    autoStart: { type: "boolean" },
    intervalSeconds: { type: "integer", minimum: 0, maximum: 86_400 },
  }, ["jobId", "resultRefs"]);
  register("ptpp.downloads.prepare", "query", "预检一个或多个搜索结果的下载目标；只返回数量、大小和目标优先级，不会执行下载。", downloadSchema, async (input) => {
    const plan = await buildDownloadPlan(input);
    return { status: plan.missingRefs.length || plan.failures.length ? "partial" : "ready", plan: plan.summary, missingRefs: plan.missingRefs, failures: plan.failures };
  });
  register("ptpp.downloads.submit", "action", "将搜索结果按站点绑定或默认下载器策略批量排队；必须明确确认后执行，不返回种子链接。", downloadSchema, async (input, request) => {
    const plan = await buildDownloadPlan(input);
    const capability = "ptpp.downloads.submit" as TMcpCapabilityName;
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? options.confirmationStore?.consume(token, capability, plan.input) : undefined;
    if (!approved) {
      if (plan.missingRefs.length || plan.failures.length) return { status: "partial", plan: plan.summary, missingRefs: plan.missingRefs, failures: plan.failures };
      const pending = options.confirmationStore?.create(capability, plan.input, `批量下载 ${plan.items.length} 个种子`, [
        { path: "count", before: 0, after: plan.items.length },
        { path: "totalBytes", before: 0, after: plan.summary.totalBytes },
        { path: "targets", before: undefined, after: plan.summary.targets },
      ]);
      if (!pending) throw new Error("confirmation store unavailable");
      pendingDownloadPlans.set(pending.confirmationId, plan.fingerprint);
      while (pendingDownloadPlans.size > 50) pendingDownloadPlans.delete(pendingDownloadPlans.keys().next().value!);
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, plan: plan.summary, requiresConfirmation: true };
    }
    const expected = pendingDownloadPlans.get(approved.confirmationId);
    pendingDownloadPlans.delete(approved.confirmationId);
    if (expected !== plan.fingerprint || plan.missingRefs.length || plan.failures.length) return { status: "conflict", message: "下载目标在确认后发生变化，请重新预检并确认。", plan: plan.summary };
    return await executeDownloadPlan(plan);
  }, "required");

  type ReseedInput = { jobId: string; resultRefs: string[] };
  type ReseedFailureReason = "result_not_found" | "torrent_fetch_failed" | "verification_timeout" | "invalid_torrent_info" | "torrent_mismatch" | "download_target_unavailable" | "download_target_ambiguous";
  type ReseedPlan = { input: ReseedInput; task: IKeepUploadTask; fingerprint: string; verifiedCount: number; siteCount: number; targetReady: boolean; reasonCounts: Partial<Record<ReseedFailureReason, number>> };
  const reseedSchema = objectSchema({
    jobId: idSchema,
    resultRefs: { type: "array", items: idSchema, minItems: 2, maxItems: 10 },
  }, ["jobId", "resultRefs"]);
  const parseReseedInput = (raw: unknown): ReseedInput => {
    const value = record(raw, ["jobId", "resultRefs"]);
    const jobId = text(value.jobId, 100, true)!;
    if (!Array.isArray(value.resultRefs) || value.resultRefs.length < 2 || value.resultRefs.length > 10) throw new Error("resultRefs must contain 2 to 10 items");
    const resultRefs = value.resultRefs.map((item) => text(item, 160, true)!);
    if (new Set(resultRefs).size !== resultRefs.length) throw new Error("resultRefs must be unique");
    return { jobId, resultRefs };
  };
  const isValidVerification = (info: ITorrentInfoForVerification | undefined): info is ITorrentInfoForVerification => Boolean(
    info && typeof info.name === "string" && info.name.trim() && Number.isFinite(info.length) && info.length > 0 &&
    Array.isArray(info.files) && info.files.length > 0 && info.files.every((file) => typeof file.path === "string" && file.path.length > 0 && Number.isFinite(file.length) && file.length >= 0),
  );
  const sameTorrentContent = (left: ITorrentInfoForVerification, right: ITorrentInfoForVerification): boolean => {
    if (left.infoHash && right.infoHash && left.infoHash.toLowerCase() === right.infoHash.toLowerCase()) return true;
    if (left.name !== right.name || left.length !== right.length || left.files.length !== right.files.length) return false;
    const signature = (files: ITorrentInfoForVerification["files"]) => files.map(({ path, length }) => `${path}\u0000${length}`).sort();
    const otherFiles = signature(right.files);
    return signature(left.files).every((file, index) => file === otherFiles[index]);
  };
  const buildReseedPlan = async (raw: unknown): Promise<ReseedPlan> => {
    const input = parseReseedInput(raw);
    const job = jobById(input.jobId);
    if (job.status === "running") throw new Error("Search is still running; wait for it to finish before verifying reseed candidates");
    if (job.status !== "completed" && job.status !== "partial") throw new Error("Only completed search results can be used for reseed verification");

    const selected: Array<{ resultRef: string; raw: JsonObject; siteId: string }> = [];
    const reasons: ReseedFailureReason[] = [];
    for (const resultRef of input.resultRefs) {
      const match = /^([^:]+):(\d+)$/.exec(resultRef);
      const index = match?.[1] === job.jobId ? Number(match[2]) - 1 : -1;
      const entry = index >= 0 ? job.internalResults[index] : undefined;
      if (!entry || !Number.isInteger(index) || index < 0 || resultRef !== `${job.jobId}:${index + 1}`) {
        reasons.push("result_not_found");
        continue;
      }
      selected.push({ resultRef, raw: entry.raw, siteId: entry.siteId });
    }

    // Invalid references fail as a set: do not fetch even the valid subset.
    // This prevents a malformed selection from triggering hidden tracker work.
    if (reasons.length) {
      return {
        input,
        task: { id: createId(), time: now(), title: "", size: 0, downloadOptions: { downloaderId: "" as any }, items: [] },
        fingerprint: confirmationFingerprint({ input, invalidReferenceCount: reasons.length }),
        verifiedCount: 0,
        siteCount: 0,
        targetReady: false,
        reasonCounts: { result_not_found: reasons.length },
      };
    }

    const storedMetadata = await metadata();
    let resolvedTarget: ReturnType<typeof resolveSiteDownloadTarget> | undefined;
    let reasonCounts: ReseedPlan["reasonCounts"] = {};
    const addReason = (reason: ReseedFailureReason) => { reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1; };
    reasons.forEach(addReason);
    const verified: Array<{ entry: typeof selected[number]; info: ITorrentInfoForVerification }> = [];
    let baseInfo: ITorrentInfoForVerification | undefined;
    const deadline = performance.now() + 25_000; // Keep the whole check within the bridge request budget.

    // Sequentially fetch at most ten torrent files. This avoids bursts against
    // trackers and mirrors the UI's content-verification rule without allowing
    // its manual “add anyway” bypass.
    for (const entry of selected) {
      let info: ITorrentInfoForVerification | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        info = await Promise.race([
          sendMessage("getTorrentInfoForVerification", { ...entry.raw, site: entry.siteId }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => { timedOut = true; reject(new Error("verification timeout")); }, Math.max(0, deadline - performance.now()));
          }),
        ]) as ITorrentInfoForVerification;
      } catch {
        if (timedOut) { addReason("verification_timeout"); break; }
        addReason("torrent_fetch_failed");
        continue;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (!isValidVerification(info)) {
        addReason("invalid_torrent_info");
        continue;
      }
      if (!baseInfo) baseInfo = info;
      else if (!sameTorrentContent(baseInfo, info)) {
        addReason("torrent_mismatch");
        continue;
      }
      verified.push({ entry, info });
    }

    if (selected.length === input.resultRefs.length && selected.length >= 2 && verified.length === selected.length) {
      const first = selected[0];
      resolvedTarget = resolveSiteDownloadTarget(storedMetadata, first.siteId);
      if (!resolvedTarget.downloaderId || !resolvedTarget.downloader?.enabled || resolvedTarget.requiresSelection) {
        addReason(resolvedTarget.requiresSelection ? "download_target_ambiguous" : "download_target_unavailable");
      }
    }

    const verifiedCount = verified.length;
    const siteCount = new Set(selected.map(({ siteId }) => siteId)).size;
    const targetReady = Boolean(resolvedTarget?.downloaderId && resolvedTarget.downloader?.enabled && !resolvedTarget.requiresSelection);
    const safeInputSummary = { jobId: input.jobId, resultRefs: input.resultRefs };
    const fingerprint = await digestRevision(confirmationFingerprint({
      input: safeInputSummary,
      rows: verified.map(({ entry, info }) => ({
        ref: entry.resultRef, site: entry.siteId,
        torrent: { hash: info.infoHash ?? "", name: info.name, length: info.length, files: info.files },
        item: { id: entry.raw.id ?? null, title: entry.raw.title ?? null, size: entry.raw.size ?? null, url: entry.raw.url ?? null, link: entry.raw.link ?? null },
      })),
      target: targetReady ? { downloaderId: resolvedTarget!.downloaderId, savePath: resolvedTarget!.savePath, label: resolvedTarget!.label, autoStart: resolvedTarget!.autoStart } : null,
    }));
    const firstEntry = selected[0];
    const downloader = resolvedTarget?.downloader;
    const task: IKeepUploadTask = {
      id: createId(),
      time: now(),
      title: String(firstEntry?.raw.title ?? "Unknown"),
      size: byteSize(firstEntry?.raw.size),
      downloadOptions: {
        downloaderId: resolvedTarget?.downloaderId ?? "",
        ...(resolvedTarget?.savePath ? { savePath: resolvedTarget.savePath } : {}),
        ...(downloader?.name ? { clientName: downloader.name } : {}),
        addTorrentOptions: {
          addAtPaused: !(resolvedTarget?.autoStart ?? true),
          ...(resolvedTarget?.label ? { label: resolvedTarget.label } : {}),
        },
      },
      items: selected.map(({ raw, siteId }) => ({
        site: siteId,
        title: String(raw.title ?? ""),
        ...(typeof raw.subTitle === "string" ? { subTitle: raw.subTitle } : {}),
        ...(typeof raw.category === "string" || typeof raw.category === "number" ? { category: raw.category } : {}),
        link: String(raw.url ?? ""),
        url: String(raw.link ?? ""),
        size: byteSize(raw.size),
        ...(typeof raw.seeders === "number" ? { seeders: raw.seeders } : {}),
        ...(typeof raw.leechers === "number" ? { leechers: raw.leechers } : {}),
      })),
    };
    return { input, task, fingerprint, verifiedCount, siteCount, targetReady, reasonCounts };
  };
  const publicReseedReport = (plan: ReseedPlan) => ({
    verifiedCount: plan.verifiedCount,
    requestedCount: plan.input.resultRefs.length,
    failedCount: plan.input.resultRefs.length - plan.verifiedCount,
    siteCount: plan.siteCount,
    reasons: plan.reasonCounts,
    targetReady: plan.targetReady,
  });
  register("ptpp.reseed.verify", "query", "按种子哈希或文件清单校验搜索结果，并检查首个种子的下载目标；只在用户要求时获取种子元数据，不返回链接、哈希或路径。", reseedSchema, async (input) => {
    const plan = await buildReseedPlan(input);
    return { status: plan.verifiedCount === plan.input.resultRefs.length && !Object.keys(plan.reasonCounts).length ? "verified" : "not_ready", ...publicReseedReport(plan) };
  });
  register("ptpp.reseed.create", "action", "仅对至少两个种子校验通过的搜索结果创建辅种任务；固定采用首个结果的站点下载目标，确认后会重新校验，失败或目标变化均不会创建。", reseedSchema, async (input, request) => {
    const plan = await buildReseedPlan(input);
    const capability = "ptpp.reseed.create" as TMcpCapabilityName;
    const token = typeof request?.confirmationToken === "string" ? request.confirmationToken : "";
    const approved = token ? options.confirmationStore?.consume(token, capability, plan.input) : undefined;
    const ready = plan.verifiedCount === plan.input.resultRefs.length && plan.targetReady && !Object.keys(plan.reasonCounts).length;
    if (!ready) {
      if (approved) pendingReseedPlans.delete(approved.confirmationId);
      return { status: approved ? "conflict" : "not_ready", ...publicReseedReport(plan) };
    }
    if (!approved) {
      const pending = options.confirmationStore?.create(capability, plan.input, `创建包含 ${plan.verifiedCount} 个一致种子的辅种任务`, [
        { path: "verifiedTorrentCount", before: 0, after: plan.verifiedCount },
        { path: "siteCount", before: undefined, after: plan.siteCount },
        { path: "downloaderId", before: undefined, after: plan.task.downloadOptions.downloaderId },
        { path: "savePathConfigured", before: undefined, after: Boolean(plan.task.downloadOptions.savePath) },
      ]);
      if (!pending) throw new Error("confirmation store unavailable");
      pendingReseedPlans.set(pending.confirmationId, { fingerprint: plan.fingerprint, task: plan.task, expiresAt: pending.expiresAt });
      while (pendingReseedPlans.size > 50) pendingReseedPlans.delete(pendingReseedPlans.keys().next().value!);
      scheduleExpiry();
      return { status: "confirmation_required", confirmationId: pending.confirmationId, expiresAt: pending.expiresAt, summary: pending.summary, diff: pending.diff, ...publicReseedReport(plan), requiresConfirmation: true };
    }
    const expected = pendingReseedPlans.get(approved.confirmationId);
    pendingReseedPlans.delete(approved.confirmationId);
    if (!expected || expected.fingerprint !== plan.fingerprint) return { status: "conflict", message: "种子校验或下载目标在确认后发生变化，请重新验证并确认。", ...publicReseedReport(plan) };
    const expectedTargetRevision = await getReseedTargetRevision(expected.task.downloadOptions);
    const saved = await sendMessage("executePtpCommand", {
      command: "reseed.create",
      input: { task: expected.task, expectedTargetRevision },
      source: "mcp",
    }) as { status?: string } | undefined;
    if (saved?.status === "conflict") return { status: "conflict", message: "下载目标在写入时发生变化，请重新验证并确认。", ...publicReseedReport(plan) };
    if (saved?.status !== "executed") throw new Error("Reseed task was not created");
    return { status: "executed", taskId: expected.task.id, createdCount: expected.task.items.length, siteCount: plan.siteCount };
  }, "required");

  register("ptpp.movies.search", "query", "查询影片候选（片名、年份、IMDb/豆瓣 ID）。多个同名候选时请让用户选择，不猜测影片。", objectSchema({ query: stringSchema, count: { type: "integer", minimum: 1, maximum: 10 } }, ["query"]), async (input) => {
    prune();
    const value = record(input, ["query", "count"]);
    const query = text(value.query, 240, true)!;
    const count = integer(value.count, 5, 1, 10);
    const response = await sendMessage("queryMovieSuggestions", { query, count });
    const items = (Array.isArray(response?.items) ? response.items : []).slice(0, count).map((item: ISocialMovieSuggestion) => {
      const ref = createId();
      candidates.set(ref, { item, expiresAt: now() + ttl });
      return safeMovie(item, ref);
    });
    while (candidates.size > 100) candidates.delete(candidates.keys().next().value!);
    scheduleExpiry();
    return { items, failed: response?.failed === true, fromCache: response?.fromCache === true, ambiguous: items.length > 1 };
  });
  register("ptpp.movies.get", "query", "读取候选或明确 IMDb/豆瓣 ID 的资料与评分，复用插件影片资料来源；可请求刷新或仅重试指定 provider。失败时仍可直接搜索关键词。", objectSchema({ candidateRef: idSchema, imdbId: { type: "string", pattern: "^tt[0-9]{7,10}$" }, doubanId: { type: "string", pattern: "^[0-9]{5,12}$" }, refresh: { type: "boolean" }, providers: { type: "array", items: { type: "string", enum: ["douban", "imdb", "tmdb", "omdb", "tvmaze"] }, maxItems: 5 } }), async (input) => {
    prune();
    const value = record(input, ["candidateRef", "imdbId", "doubanId", "refresh", "providers"]);
    const specified = [value.candidateRef, value.imdbId, value.doubanId].filter((item) => item !== undefined);
    if (specified.length !== 1) throw new Error("Choose a candidate or one external ID");
    let identity;
    if (value.candidateRef) {
      const candidate = candidates.get(text(value.candidateRef, 100, true)!);
      if (!candidate) throw new Error("Movie candidate expired");
      const enriched = await sendMessage("getMovieSuggestionDetails", { item: candidate.item });
      identity = createMovieIdentityFromSuggestion(enriched.item ?? candidate.item, (enriched.item ?? candidate.item).searchTerm);
    } else {
      const imdb = text(value.imdbId, 12);
      const douban = text(value.doubanId, 12);
      if (imdb && !/^tt\d{7,10}$/.test(imdb) || douban && !/^\d{5,12}$/.test(douban)) throw new Error("Invalid movie ID");
      identity = parseDirectMovieIdentity(imdb ? `imdb|${imdb}` : `douban|${douban}`);
    }
    if (!identity) throw new Error("Movie identity unavailable");
    const providerNames = new Set<TMovieProviderName>(["douban", "imdb", "tmdb", "tvmaze", "omdb"]);
    const providers = Array.isArray(value.providers)
      ? [...new Set(value.providers.filter((provider): provider is TMovieProviderName => typeof provider === "string" && providerNames.has(provider as TMovieProviderName)))]
      : [];
    const response = await sendMessage("getMovieEntity", {
      identity,
      allowStale: value.refresh === true ? false : true,
      ...(providers.length ? { forceProviders: providers } : {}),
    });
    const entity = response?.entity ?? {};
    const details: JsonObject = {};
    for (const key of ["title", "originalTitle", "aliases", "year", "mediaType", "regions", "genres", "directors", "writers", "cast", "releaseDates", "runtimes", "summary"]) {
      const field = entity[key];
      if (typeof field?.value === "string") details[key] = { value: redactMcpText(field.value, key === "summary" ? 3_000 : 500), source: field.source };
      else if (Array.isArray(field?.value)) details[key] = { value: field.value.filter((item: unknown) => typeof item === "string").slice(0, 20).map((item: string) => redactMcpText(item, 160)), source: field.source };
    }
    return { ids: normalizeMovieExternalIds(entity.ids ?? identity.ids), title: redactMcpText(identity.title, 500), details,
      ratings: Object.values(entity.ratings ?? {}).map((rating: any) => ({ source: rating.source, score: rating.score, scale: rating.scale, count: rating.count })),
      providers: Object.values(response?.providers ?? {}).map((provider: any) => ({ provider: provider.provider, state: provider.state, errorCode: provider.errorCode })),
      fromCache: response?.fromCache === true, stale: response?.stale === true };
  });
  register("ptpp.movies.recommendations", "query", "读取影片、剧集和动漫推荐；可刷新推荐缓存并按类别筛选，选择后可将返回的条目交给 movies.get 或 search.start。", objectSchema({ flush: { type: "boolean" }, category: { type: "string", enum: ["movie", "tv", "variety", "anime"] }, count: { type: "integer", minimum: 1, maximum: 40 } }), async (input) => {
    const value = record(input, ["flush", "category", "count"]);
    const result = await sendMessage("getSocialRecommendations", { flush: value.flush === true, enrichment: "all" });
    const category = typeof value.category === "string" ? value.category as TSocialRecommendationCategory : undefined;
    const count = integer(value.count, 20, 1, 40);
    const items = (Array.isArray(result?.items) ? result.items : [])
      .filter((item: ISocialRecommendationItem) => !category || item.category === category)
      .slice(0, count)
      .map((item: ISocialRecommendationItem) => {
        const candidateRef = item.site === "douban" ? createId() : undefined;
        if (candidateRef) candidates.set(candidateRef, {
          item: {
              site: "douban", id: item.id, title: item.title,
              originalTitle: item.titles?.[0], year: item.releaseYear,
              sourceUrl: "", searchTerm: `douban|${item.id}`,
            },
            expiresAt: now() + ttl,
          });
        return { ...safeRecommendation(item), ...(candidateRef ? { candidateRef } : {}) };
      });
    while (candidates.size > 100) candidates.delete(candidates.keys().next().value!);
    scheduleExpiry();
    return { items, hasFailedSources: result?.hasFailedSources === true, refreshed: value.flush === true };
  });
  register("ptpp.search.plans", "query", "读取可用搜索方案和默认方案。按返回 ID 搜索，默认方案遵循用户当前配置。", objectSchema({}), async (input) => {
    record(input, []);
    const stored = await metadata();
    const defaultPlan = await resolveSearchSolution(stored, readSite, "default");
    const allPlan = await resolveSearchSolution(stored, readSite, "all");
    return { defaultSolutionId: stored.defaultSolutionId || "default", items: [
      { id: "default", name: "默认搜索方案", siteCount: new Set(defaultPlan?.solutions.map((entry) => entry.siteId)).size, default: true },
      { id: "all", name: "全部可搜索站点", siteCount: new Set(allPlan?.solutions.map((entry) => entry.siteId)).size, default: false },
      ...Object.values(stored.solutions ?? {}).filter((plan) => plan.enabled !== false).map((plan) => ({ id: plan.id, name: redactMcpText(plan.name, 160), siteCount: new Set(plan.solutions.map((item) => item.siteId)).size, default: plan.id === stored.defaultSolutionId })),
    ] };
  });
  register("ptpp.search.start", "action", "用户明确要求时启动资源搜索；keyword 与 candidateRef 必须二选一。candidateRef 来自 ptpp.movies.search 的本地候选，绑定后会用候选的已验证外部身份/搜索词请求站点；通过 status/results 继续查询，不重复发起同一搜索。", objectSchema({ keyword: stringSchema, candidateRef: idSchema, siteIds: siteIdsSchema, solutionId: idSchema, filters: filtersSchema, sort: sortSchema }, []), async (input) => {
    prune();
    const value = record(input, ["keyword", "candidateRef", "siteIds", "solutionId", "filters", "sort"]);
    if ((value.keyword === undefined) === (value.candidateRef === undefined)) throw new Error("Provide exactly one of keyword or candidateRef");
    let movieIdentity: IMovieSearchIdentity | undefined;
    let keyword: string;
    if (value.candidateRef !== undefined) {
      const ref = text(value.candidateRef, 100, true)!;
      const candidate = candidates.get(ref);
      if (!candidate || candidate.expiresAt <= now()) {
        candidates.delete(ref);
        scheduleExpiry();
        throw new Error("Movie candidate expired or not found; run movies.search again");
      }
      // Candidate references are minted by movies.search and resolve locally,
      // avoiding a duplicate provider request after the user selects a movie.
      movieIdentity = createMovieIdentityFromSuggestion(candidate.item, candidate.item.searchTerm, "explicit-candidate", now());
      if (!movieIdentity.boundSearchTerm || !movieIdentity.canonicalKey) throw new Error("Movie candidate has no verified search identity");
      keyword = movieIdentity.boundSearchTerm;
    } else {
      keyword = text(value.keyword, 240, true)!;
    }
    const selectedSites = sites(value.siteIds);
    const solutionId = text(value.solutionId, 100) ?? (selectedSites?.length ? `site:${selectedSites.join(",")}` : "default");
    const initialFilters = filters(value.filters);
    const initialSort = sort(value.sort);
    const [stored, config] = await Promise.all([metadata(), sendMessage("getExtStorage", "config")]);
    for (const id of selectedSites ?? []) if (!Object.hasOwn(stored.sites ?? {}, id)) throw new Error("Requested site is not configured");
    if (!["default", "all"].includes(solutionId) && !solutionId.startsWith("site:") && stored.solutions?.[solutionId]?.enabled === false) throw new Error("Search plan is disabled");
    const plan = await resolveSearchSolution(stored, readSite, solutionId);
    if (!plan) throw new Error("Search plan not found");
    const entries = plan.solutions.filter((entry) => !selectedSites?.length || selectedSites.includes(entry.siteId)).flatMap((entry) =>
      Object.entries(entry.searchEntries).filter(([, settings]) => settings.enabled !== false).map(([entryId, settings]) => ({ siteId: entry.siteId, entryId, settings })),
    );
    if (!entries.length) throw new Error("No enabled search entries in this scope");
    if (config?.searchEntity?.treatTTQueryAsImdbSearch !== false && /^tt\d{7,10}$/.test(keyword)) keyword = `imdb|${keyword}`;
    while (jobs.size >= maxJobs) {
      const oldest = [...jobs.values()].find((job) => job.status !== "running");
      if (!oldest) throw new Error("Too many running searches; wait or cancel one");
      jobs.delete(oldest.jobId);
    }
    const concurrency = Math.max(1, Math.min(10, Math.floor(Number(config?.searchEntity?.queueConcurrency) || 3)));
    requestQueue.concurrency = concurrency;
    const queue = new PQueue({ concurrency });
    const jobId = createId();
    const job: SearchJob = { jobId, keyword, solutionId: plan.id, ...(movieIdentity ? { movieIdentity } : {}), status: "running", createdAt: now(), expiresAt: now() + ttl,
      completedEntries: 0, startedEntries: 0, totalEntries: entries.length, results: [], internalResults: [],
      entries: entries.map(({ siteId, entryId, settings }) => ({ siteId, entryId, settings: settings as JsonObject })), failures: [], seen: new Set(), filters: initialFilters, sort: initialSort, truncated: false, queue };
    jobs.set(jobId, job);
    scheduleExpiry();
    for (const entry of entries) {
      void queue.add(async () => requestQueue.add(async () => {
        if (job.status !== "running" || job.expiresAt <= now()) return;
        job.startedEntries++;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const budget = options.requestTimeoutMs ?? Math.max(5_000, Math.min(120_000, Number(stored.sites[entry.siteId]?.timeout) || 30_000));
          const response = await Promise.race([
            sendMessage("getSiteSearchResult", { siteId: entry.siteId, keyword, searchEntry: entry.settings }),
            new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("timeout")), budget + (options.requestTimeoutMs ? 0 : 1_000)); }),
          ]);
          if (job.status !== "running" || job.expiresAt <= now()) return;
          const status = response?.status;
          if (![EResultParseStatus.success, EResultParseStatus.noResults].includes(status)) {
            job.failures.push({ siteId: entry.siteId, entryId: entry.entryId, status: EResultParseStatus[status] ?? "unknownError", message: "站点搜索未成功；请检查该站点的登录状态或搜索入口。" });
            return;
          }
          for (const raw of Array.isArray(response.data) ? response.data : []) {
            if (!raw || typeof raw !== "object") continue;
            const key = `${entry.siteId}:${raw.id ?? raw.title}`;
            if (job.seen.has(key)) continue;
            const imdb = keyword.match(/^imdb\|(tt\d{7,10})$/)?.[1];
            if (imdb && config?.searchEntity?.forceImdbIdMatchFilter && raw.ext_imdb && String(raw.ext_imdb).match(/tt\d{7,10}/)?.[0] !== imdb) continue;
            if (job.results.length >= maxResults) { job.truncated = true; break; }
            job.seen.add(key);
            job.internalResults.push({ raw: raw as JsonObject, siteId: entry.siteId, entryId: entry.entryId });
            job.results.push(publicTorrent(raw, entry.siteId, `${jobId}:${job.results.length + 1}`));
          }
        } catch (error) {
          if (job.status === "running") job.failures.push({ siteId: entry.siteId, entryId: entry.entryId, status: error instanceof Error && error.message === "timeout" ? "timeout" : "failed", message: "站点搜索请求失败或超时；其他站点结果不受影响。" });
        } finally {
          if (timeout) clearTimeout(timeout);
          job.completedEntries++;
        }
      })).catch(() => undefined);
    }
    void queue.onIdle().then(() => {
      if (job.status === "running") job.status = job.failures.length === job.totalEntries ? "failed" : job.failures.length ? "partial" : "completed";
    });
    return summary(job);
  });
  register("ptpp.search.present", "action", "将已有搜索任务展示到 PTPP 搜索结果页；只在用户明确要求查看结果时调用，不会重新请求站点。", objectSchema({ jobId: idSchema, filters: filtersSchema, sort: sortSchema }, ["jobId"]), async (input) => {
    prune();
    const value = record(input, ["jobId", "filters", "sort"]);
    const job = jobById(value.jobId);
    const createdAt = now();
    const expiresAt = createdAt + Math.min(ttl, 5 * 60_000);
    const presentationId = createId();
    presentations.set(presentationId, {
      jobId: job.jobId,
      filters: value.filters === undefined ? job.filters : filters(value.filters),
      sort: value.sort === undefined ? job.sort : sort(value.sort),
      createdAt,
      expiresAt,
    });
    while (presentations.size > 16) presentations.delete(presentations.keys().next().value!);
    scheduleExpiry();
    try {
      await sendMessage("openOptionsPage", { path: "/search-entity", query: { mcpPresentation: presentationId }, reuseExisting: true });
    } catch (error) {
      presentations.delete(presentationId);
      throw error;
    }
    return { status: job.status === "running" ? "staged" : "opened", presentationId, jobId: job.jobId, keyword: job.keyword, solutionId: job.solutionId, expiresAt, resultCount: job.results.length };
  });
  register("ptpp.search.filter", "action", "筛选当前搜索页或指定搜索任务的已有结果；不重新搜索。传入 filters:{} 可清空筛选。指定 jobId 但没有对应打开页面时，仅更新该任务独立结果筛选。", objectSchema({ jobId: idSchema, instanceId: idSchema, filters: filtersSchema }, ["filters"]), async (input) => {
    const value = record(input, ["jobId", "instanceId", "filters"]);
    const nextFilters = filters(value.filters);
    const explicitJobId = value.jobId === undefined ? undefined : text(value.jobId, 100, true)!;
    const instanceId = value.instanceId === undefined ? undefined : text(value.instanceId, 100, true)!;
    if (!options.view) {
      if (!explicitJobId || instanceId) return { status: "not_open" };
      const job = jobById(explicitJobId);
      job.filters = nextFilters;
      return { ...summary(job), status: "job_only", jobStatus: job.status };
    }
    const resolution = options.view.resolve({ ...(instanceId ? { instanceId } : {}), ...(explicitJobId ? { jobId: explicitJobId } : {}) });
    if (resolution.status === "not_open") {
      if (!explicitJobId || instanceId) return { status: "not_open" };
      const job = jobById(explicitJobId);
      job.filters = nextFilters;
      return { ...summary(job), status: "job_only", jobStatus: job.status };
    }
    if (resolution.status !== "found") return { status: resolution.status };
    const target = resolution.target;
    const linkedJobId = target.jobId;
    let job: SearchJob | undefined;
    if (linkedJobId) {
      try { job = jobById(linkedJobId); }
      catch { return { status: "expired", jobId: linkedJobId }; }
    }
    let pageSort: SearchSort | undefined;
    const stateSort = target.state?.sortBy?.find((entry) => SEARCH_COLUMNS.includes(entry.key as any) && entry.key !== "action");
    if (stateSort) {
      try { pageSort = sort({ field: stateSort.key, direction: stateSort.order }); } catch { /* fall back to job/default sort */ }
    }
    const nextSort = pageSort ?? job?.sort ?? { field: "seeders", direction: "desc" as const };
    // Filtering should not reset an ordinary page's sort/multi-sort state; the
    // linked presentation uses the effective current sort only as its ordering.
    const patch: IMcpSearchViewPatch = { filters: nextFilters };
    if (job) patch.presentation = presentationPayload(job, nextFilters, nextSort);
    const applied = await options.view.apply(target, patch);
    if (applied.status !== "applied") return { status: applied.status, ...(applied.instanceId ? { instanceId: applied.instanceId } : {}) };
    if (job) { job.filters = nextFilters; job.sort = nextSort; }
    return { ...(job ? summary(job) : {}), status: "applied", ...(job ? { jobStatus: job.status } : {}), ...(applied.state ? { state: applied.state } : {}), ...(applied.instanceId ? { instanceId: applied.instanceId } : {}) };
  });
  register("ptpp.search.display", "action", "调整已打开搜索结果页的列、排序和分页显示；不更改全局配置。指定的搜索任务会在应用成功后同步排序，过滤条件沿用该页面当前条件。", objectSchema({ jobId: idSchema, instanceId: idSchema, columns: { type: "array", items: { type: "string", enum: [...SEARCH_COLUMNS] }, maxItems: SEARCH_COLUMNS.length }, sort: sortSchema, page: { type: "integer", minimum: 1, maximum: 100_000 }, itemsPerPage: { type: "integer", enum: [...SEARCH_PAGE_SIZES] } }), async (input) => {
    const value = record(input, ["jobId", "instanceId", "columns", "sort", "page", "itemsPerPage"]);
    const explicitJobId = value.jobId === undefined ? undefined : text(value.jobId, 100, true)!;
    const instanceId = value.instanceId === undefined ? undefined : text(value.instanceId, 100, true)!;
    if (value.columns !== undefined && !Array.isArray(value.columns)) throw new Error("Invalid columns");
    const columns = value.columns === undefined ? undefined : normalizeSearchColumns(value.columns as string[]);
    const nextSort = value.sort === undefined ? undefined : sort(value.sort);
    const page = value.page === undefined ? undefined : integer(value.page, 1, 1, 100_000);
    if (value.itemsPerPage !== undefined && !(SEARCH_PAGE_SIZES as readonly unknown[]).includes(value.itemsPerPage)) throw new Error("Unsupported search page size");
    const itemsPerPage = value.itemsPerPage as 10 | 25 | 50 | undefined;
    if (!options.view) return { status: "not_open" };
    const resolution = options.view.resolve({ ...(instanceId ? { instanceId } : {}), ...(explicitJobId ? { jobId: explicitJobId } : {}) });
    if (resolution.status !== "found") return { status: resolution.status };
    const target = resolution.target;
    const linkedJobId = target.jobId;
    // Pure view controls should still work for a cached presentation after the MCP job expires.
    let job: SearchJob | undefined;
    if (linkedJobId && nextSort) {
      try { job = jobById(linkedJobId); } catch { job = undefined; }
    }
    const patch: IMcpSearchViewPatch = {
      ...(columns ? { columns } : {}), ...(nextSort ? { sort: nextSort } : {}),
      ...(page !== undefined ? { page } : {}), ...(itemsPerPage !== undefined ? { itemsPerPage } : {}),
    };
    if (job && nextSort) patch.presentation = presentationPayload(job, target.filters ?? job.filters, nextSort);
    const applied = await options.view.apply(target, patch);
    if (applied.status !== "applied") return { status: applied.status, ...(applied.instanceId ? { instanceId: applied.instanceId } : {}) };
    if (job && nextSort) job.sort = nextSort;
    return { ...(job ? summary(job) : {}), status: "applied", ...(job ? { jobStatus: job.status } : {}), ...(applied.state ? { state: applied.state } : {}), ...(applied.instanceId ? { instanceId: applied.instanceId } : {}) };
  });
  register("ptpp.search.status", "query", "读取搜索进度；running 表示仍在检索，不能将暂时无结果当作最终无结果。", objectSchema({ jobId: idSchema }, ["jobId"]), async (input) => {
    const value = record(input, ["jobId"]);
    return summary(jobById(value.jobId));
  });
  register("ptpp.search.results", "query", "分页读取并筛选已有搜索结果，不重新请求站点。默认保留该任务上次的筛选/排序；传 filters:{} 清除筛选。仅匹配标题/副标题/标签已提供的信息，不猜测缺失属性。", objectSchema({ jobId: idSchema, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 50 }, filters: filtersSchema, sort: sortSchema }, ["jobId"]), async (input) => {
    const value = record(input, ["jobId", "offset", "limit", "filters", "sort"]);
    const job = jobById(value.jobId);
    const offset = integer(value.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = integer(value.limit, 10, 1, 50);
    if (value.filters !== undefined) job.filters = filters(value.filters);
    if (value.sort !== undefined) job.sort = sort(value.sort);
    const items = sortSearchRows(job.internalResults.map((entry, index) => ({
      ...entry.raw,
      site: entry.siteId,
      status: entry.raw.status ?? ETorrentStatus.unknown,
      publicRow: job.results[index],
    })).filter((row) => matches(row, job.filters)), job.sort).map(({ publicRow }) => publicRow);
    return { ...summary(job), items: items.slice(offset, offset + limit), total: items.length, unfilteredTotal: job.results.length, offset, limit,
      ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}), failures: job.failures };
  });
  register("ptpp.search.cancel", "action", "取消已有搜索的排队任务并忽略迟到结果；已经发往站点的请求可能仍会完成，不执行下载。", objectSchema({ jobId: idSchema }, ["jobId"]), async (input) => {
    const value = record(input, ["jobId"]);
    const job = jobById(value.jobId);
    const inFlightMayComplete = job.status === "running" && job.queue.pending > 0;
    if (job.status === "running") { job.status = "cancelled"; job.queue.clear(); }
    return { ...summary(job), inFlightMayComplete };
  });
  for (const action of ["pause", "resume"] as const) {
    register(`ptpp.search.${action}`, "action", action === "pause" ? "暂停搜索队列；不会取消已经发往站点的请求。" : "继续已暂停的搜索队列。", objectSchema({ jobId: idSchema }, ["jobId"]), async (input) => {
      const value = record(input, ["jobId"]);
      const job = jobById(value.jobId);
      if (job.status === "running") {
        if (action === "pause") job.queue.pause();
        else job.queue.start();
      }
      return { ...summary(job), action };
    });
  }
  register("ptpp.search.retry", "action", "重新执行一个已完成或部分失败的搜索；可只重试失败站点，不会混入原任务结果。", objectSchema({ jobId: idSchema, failedOnly: { type: "boolean" } }, ["jobId"]), async (input) => {
    const value = record(input, ["jobId", "failedOnly"]);
    const job = jobById(value.jobId);
    if (job.status === "running") throw new Error("Search is still running; cancel it or wait for it to finish before retrying");
    const failedOnly = value.failedOnly === true;
    const failedSiteIds = [...new Set(job.failures.map((item) => typeof item.siteId === "string" ? item.siteId : "").filter(Boolean))];
    if (failedOnly && failedSiteIds.length === 0) return { status: "no_change", previousJobId: job.jobId, reason: "no_failed_sites" };
    const start = handlers.get("ptpp.search.start");
    if (!start) throw new Error("search start capability unavailable");
    const restarted = await start({
      keyword: job.keyword,
      ...(failedOnly ? { siteIds: failedSiteIds } : {}),
      solutionId: job.solutionId,
      filters: job.filters,
      sort: job.sort,
    });
    // Retry uses the persisted term even if the short-lived candidate cache
    // has expired, and carries the selected identity into presentation.
    if (job.movieIdentity) jobById((restarted as ReturnType<typeof summary>).jobId).movieIdentity = job.movieIdentity;
    return { status: "restarted", scope: failedOnly ? "failed" : "all", previousJobId: job.jobId, job: restarted };
  });
  const consumePresentation = async (token: string): Promise<IMcpSearchPresentationPayload | { status: "pending" | "expired" } | undefined> => {
    prune();
    const presentation = presentations.get(token);
    if (!presentation) return { status: "expired" };
    const job = jobs.get(presentation.jobId);
    if (!job) { presentations.delete(token); return { status: "expired" }; }
    if (job.status === "running") return { status: "pending" };
    presentations.delete(token);
    return presentationPayload(job, presentation.filters, presentation.sort, token);
  };
  return { descriptors, handlers, consumePresentation };
}
