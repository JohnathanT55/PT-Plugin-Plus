import PQueue from "p-queue";
import { EResultParseStatus } from "../../../packages/site/types/base.ts";
import { ETorrentStatus } from "../../../packages/site/types/torrent.ts";
import { createMovieIdentityFromSuggestion, type IMovieSearchIdentity } from "../../../packages/social/movieEntity.ts";
import type { ISocialMovieSuggestion } from "../../../packages/social/movieSuggestions.ts";
import type {
  IMcpCapabilityDescriptor,
  IMcpSearchPresentationPayload,
  IMcpToolRequest,
  TMcpCapabilityName,
} from "../../shared/mcpBridge.ts";
import type { IMcpSearchViewPatch } from "../../shared/mcpSearchView.ts";
import { resolveSearchSolution } from "../../shared/searchPlan.ts";
import {
  normalizeSearchColumns,
  SEARCH_COLUMNS,
  SEARCH_PAGE_SIZES,
  sortSearchRows,
  type SearchFilters,
  type SearchSort,
} from "../../shared/searchView.ts";
import type { IMetadataPiniaStorageSchema } from "../../shared/types.ts";
import type { IMcpBusinessRegistry, TMcpMessage } from "./mcpBusinessCapabilities.ts";
import { createMcpMutationGuard } from "./mcpMutationPipeline.ts";
import { registerSearchActionCapabilities } from "./mcpSearch/actions.ts";
import { registerMovieAndPlanCapabilities } from "./mcpSearch/moviesAndPlans.ts";
import {
  filters,
  filtersSchema,
  idSchema,
  integer,
  type JsonObject,
  matches,
  objectSchema,
  publicTorrent,
  record,
  type SearchJob,
  type SearchOptions,
  type SearchRegisterFn,
  siteIdsSchema,
  sites,
  sort,
  sortSchema,
  stringSchema,
  text,
} from "./mcpSearch/schemas.ts";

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
  const presentations = new Map<
    string,
    { jobId: string; filters: SearchFilters; sort: SearchSort; createdAt: number; expiresAt: number }
  >();
  // One request queue across all assistant jobs so starting another conversation
  // does not multiply the user's configured per-site request concurrency.
  const requestQueue = new PQueue({ concurrency: 3 });
  let expirationTimer: ReturnType<typeof setTimeout> | undefined;
  const guard = options.confirmationStore ? createMcpMutationGuard(options.confirmationStore) : undefined;
  const handlers = new Map<TMcpCapabilityName, (input: unknown, request?: IMcpToolRequest) => Promise<unknown>>();
  const descriptors: IMcpCapabilityDescriptor[] = [];

  const register: SearchRegisterFn = (id, kind, description, inputSchema, handler, confirmation = "none") => {
    descriptors.push({
      id: id as TMcpCapabilityName,
      kind,
      description,
      version: 1,
      sensitivity: "account",
      confirmation,
      inputSchema,
      outputSchema: { type: "object" },
      maxResultBytes: 262_144,
    });
    handlers.set(id as TMcpCapabilityName, handler);
  };

  function prune() {
    for (const [id, job] of jobs) {
      if (job.expiresAt <= now()) {
        job.status = "cancelled";
        job.queue.clear();
        jobs.delete(id);
      }
    }
    for (const [id, candidate] of candidates) if (candidate.expiresAt <= now()) candidates.delete(id);
    for (const [id, presentation] of presentations) if (presentation.expiresAt <= now()) presentations.delete(id);
  }

  function scheduleExpiry() {
    if (expirationTimer) clearTimeout(expirationTimer);
    const expiryDates = [...jobs.values(), ...candidates.values(), ...presentations.values()].map(
      (value) => value.expiresAt,
    );
    if (!expiryDates.length) return;
    expirationTimer = setTimeout(() => {
      prune();
      scheduleExpiry();
    }, Math.max(1, Math.min(...expiryDates) - now()));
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
    return {
      jobId: job.jobId,
      keyword: job.keyword,
      solutionId: job.solutionId,
      status: job.status,
      createdAt: job.createdAt,
      expiresAt: job.expiresAt,
      resultCount: job.results.length,
      totalEntries: job.totalEntries,
      completedEntries: job.completedEntries,
      failureCount: job.failures.length,
      paused: job.queue.isPaused,
      filters: job.filters,
      sort: job.sort,
      truncated: job.truncated,
      jobTruncated: job.truncated,
    };
  }

  function presentationPayload(
    job: SearchJob,
    filter: SearchFilters,
    order: SearchSort,
    presentationId = "",
  ): IMcpSearchPresentationPayload {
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
    const ordered = sortSearchRows(
      sorted.map(({ raw, sortRow, index }) => ({ ...sortRow, raw, index })),
      order,
    );
    const bounded = ordered.slice(0, maxPresentationResults).map(({ raw }) => raw);
    const searchPlan: Record<string, Record<string, unknown>> = {};
    for (const entry of job.entries) {
      const key = `${entry.siteId}|$|${entry.entryId}`;
      const count = job.internalResults.filter(
        (item) => item.siteId === entry.siteId && item.entryId === entry.entryId,
      ).length;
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
      presentationId,
      jobId: job.jobId,
      keyword: job.keyword,
      solutionId: job.solutionId,
      createdAt: job.createdAt,
      ...(job.movieIdentity ? { movieIdentity: job.movieIdentity } : {}),
      filters: filter,
      sort: order,
      totalResults: ordered.length,
      presentationTruncated: ordered.length > maxPresentationResults,
      jobTruncated: job.truncated,
      searchResult: bounded,
      searchPlan,
      failures: job.failures,
    };
  }

  const metadata = async () => (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;

  registerSearchActionCapabilities({ register, sendMessage, guard, prune, jobById, metadata, now, createId });
  registerMovieAndPlanCapabilities({
    register,
    sendMessage,
    candidates,
    prune,
    scheduleExpiry,
    metadata,
    readSite,
    ttl,
    now,
    createId,
  });

  register(
    "ptpp.search.start",
    "action",
    "用户明确要求时启动资源搜索；keyword 与 candidateRef 必须二选一。candidateRef 来自 ptpp.movies.search 的本地候选，绑定后会用候选的已验证外部身份/搜索词请求站点；通过 status/results 继续查询，不重复发起同一搜索。",
    objectSchema({ keyword: stringSchema, candidateRef: idSchema, siteIds: siteIdsSchema, solutionId: idSchema, filters: filtersSchema, sort: sortSchema }, []),
    async (input) => {
      prune();
      const value = record(input, ["keyword", "candidateRef", "siteIds", "solutionId", "filters", "sort"]);
      if ((value.keyword === undefined) === (value.candidateRef === undefined)) {
        throw new Error("Provide exactly one of keyword or candidateRef");
      }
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
        if (!movieIdentity.boundSearchTerm || !movieIdentity.canonicalKey) {
          throw new Error("Movie candidate has no verified search identity");
        }
        keyword = movieIdentity.boundSearchTerm;
      } else {
        keyword = text(value.keyword, 240, true)!;
      }
      const selectedSites = sites(value.siteIds);
      const solutionId = text(value.solutionId, 100) ?? (selectedSites?.length ? `site:${selectedSites.join(",")}` : "default");
      const initialFilters = filters(value.filters);
      const initialSort = sort(value.sort);
      const [stored, config] = await Promise.all([metadata(), sendMessage("getExtStorage", "config")]);
      for (const id of selectedSites ?? []) {
        if (!Object.hasOwn(stored.sites ?? {}, id)) throw new Error("Requested site is not configured");
      }
      if (!["default", "all"].includes(solutionId) && !solutionId.startsWith("site:") && stored.solutions?.[solutionId]?.enabled === false) {
        throw new Error("Search plan is disabled");
      }
      const plan = await resolveSearchSolution(stored, readSite, solutionId);
      if (!plan) throw new Error("Search plan not found");
      const entries = plan.solutions
        .filter((entry) => !selectedSites?.length || selectedSites.includes(entry.siteId))
        .flatMap((entry) =>
          Object.entries(entry.searchEntries)
            .filter(([, settings]) => settings.enabled !== false)
            .map(([entryId, settings]) => ({ siteId: entry.siteId, entryId, settings })),
        );
      if (!entries.length) throw new Error("No enabled search entries in this scope");
      if (config?.searchEntity?.treatTTQueryAsImdbSearch !== false && /^tt\d{7,10}$/.test(keyword)) {
        keyword = `imdb|${keyword}`;
      }
      while (jobs.size >= maxJobs) {
        const oldest = [...jobs.values()].find((job) => job.status !== "running");
        if (!oldest) throw new Error("Too many running searches; wait or cancel one");
        jobs.delete(oldest.jobId);
      }
      const concurrency = Math.max(1, Math.min(10, Math.floor(Number(config?.searchEntity?.queueConcurrency) || 3)));
      requestQueue.concurrency = concurrency;
      const queue = new PQueue({ concurrency });
      const jobId = createId();
      const job: SearchJob = {
        jobId,
        keyword,
        solutionId: plan.id,
        ...(movieIdentity ? { movieIdentity } : {}),
        status: "running",
        createdAt: now(),
        expiresAt: now() + ttl,
        completedEntries: 0,
        startedEntries: 0,
        totalEntries: entries.length,
        results: [],
        internalResults: [],
        entries: entries.map(({ siteId, entryId, settings }) => ({ siteId, entryId, settings: settings as JsonObject })),
        failures: [],
        seen: new Set(),
        filters: initialFilters,
        sort: initialSort,
        truncated: false,
        queue,
      };
      jobs.set(jobId, job);
      scheduleExpiry();
      for (const entry of entries) {
        void queue
          .add(async () =>
            requestQueue.add(async () => {
              if (job.status !== "running" || job.expiresAt <= now()) return;
              job.startedEntries++;
              let timeout: ReturnType<typeof setTimeout> | undefined;
              try {
                const budget =
                  options.requestTimeoutMs ??
                  Math.max(5_000, Math.min(120_000, Number(stored.sites[entry.siteId]?.timeout) || 30_000));
                const response = await Promise.race([
                  sendMessage("getSiteSearchResult", { siteId: entry.siteId, keyword, searchEntry: entry.settings }),
                  new Promise<never>((_, reject) => {
                    timeout = setTimeout(
                      () => reject(new Error("timeout")),
                      budget + (options.requestTimeoutMs ? 0 : 1_000),
                    );
                  }),
                ]);
                if (job.status !== "running" || job.expiresAt <= now()) return;
                const status = response?.status;
                if (![EResultParseStatus.success, EResultParseStatus.noResults].includes(status)) {
                  job.failures.push({
                    siteId: entry.siteId,
                    entryId: entry.entryId,
                    status: EResultParseStatus[status] ?? "unknownError",
                    message: "站点搜索未成功；请检查该站点的登录状态或搜索入口。",
                  });
                  return;
                }
                for (const raw of Array.isArray(response.data) ? response.data : []) {
                  if (!raw || typeof raw !== "object") continue;
                  const key = `${entry.siteId}:${raw.id ?? raw.title}`;
                  if (job.seen.has(key)) continue;
                  const imdb = keyword.match(/^imdb\|(tt\d{7,10})$/)?.[1];
                  if (imdb && config?.searchEntity?.forceImdbIdMatchFilter && raw.ext_imdb && String(raw.ext_imdb).match(/tt\d{7,10}/)?.[0] !== imdb) {
                    continue;
                  }
                  if (job.results.length >= maxResults) {
                    job.truncated = true;
                    break;
                  }
                  job.seen.add(key);
                  job.internalResults.push({ raw: raw as JsonObject, siteId: entry.siteId, entryId: entry.entryId });
                  job.results.push(publicTorrent(raw, entry.siteId, `${jobId}:${job.results.length + 1}`));
                }
              } catch (error) {
                if (job.status === "running") {
                  job.failures.push({
                    siteId: entry.siteId,
                    entryId: entry.entryId,
                    status: error instanceof Error && error.message === "timeout" ? "timeout" : "failed",
                    message: "站点搜索请求失败或超时；其他站点结果不受影响。",
                  });
                }
              } finally {
                if (timeout) clearTimeout(timeout);
                job.completedEntries++;
              }
            }),
          )
          .catch(() => undefined);
      }
      void queue.onIdle().then(() => {
        if (job.status === "running") {
          job.status = job.failures.length === job.totalEntries ? "failed" : job.failures.length ? "partial" : "completed";
        }
      });
      return summary(job);
    },
  );

  register(
    "ptpp.search.present",
    "action",
    "将已有搜索任务展示到 PTPP 搜索结果页；只在用户明确要求查看结果时调用，不会重新请求站点。",
    objectSchema({ jobId: idSchema, filters: filtersSchema, sort: sortSchema }, ["jobId"]),
    async (input) => {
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
      return {
        status: job.status === "running" ? "staged" : "opened",
        presentationId,
        jobId: job.jobId,
        keyword: job.keyword,
        solutionId: job.solutionId,
        expiresAt,
        resultCount: job.results.length,
      };
    },
  );

  register(
    "ptpp.search.filter",
    "action",
    "筛选当前搜索页或指定搜索任务的已有结果；不重新搜索。传入 filters:{} 可清空筛选。指定 jobId 但没有对应打开页面时，仅更新该任务独立结果筛选。",
    objectSchema({ jobId: idSchema, instanceId: idSchema, filters: filtersSchema }, ["filters"]),
    async (input) => {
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
      const resolution = options.view.resolve({
        ...(instanceId ? { instanceId } : {}),
        ...(explicitJobId ? { jobId: explicitJobId } : {}),
      });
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
        try {
          job = jobById(linkedJobId);
        } catch {
          return { status: "expired", jobId: linkedJobId };
        }
      }
      let pageSort: SearchSort | undefined;
      const stateSort = target.state?.sortBy?.find((entry) => SEARCH_COLUMNS.includes(entry.key as any) && entry.key !== "action");
      if (stateSort) {
        try {
          pageSort = sort({ field: stateSort.key, direction: stateSort.order });
        } catch {
          /* fall back to job/default sort */
        }
      }
      const nextSort = pageSort ?? job?.sort ?? { field: "seeders", direction: "desc" as const };
      const patch: IMcpSearchViewPatch = { filters: nextFilters };
      if (job) patch.presentation = presentationPayload(job, nextFilters, nextSort);
      const applied = await options.view.apply(target, patch);
      if (applied.status !== "applied") return { status: applied.status, ...(applied.instanceId ? { instanceId: applied.instanceId } : {}) };
      if (job) {
        job.filters = nextFilters;
        job.sort = nextSort;
      }
      return {
        ...(job ? summary(job) : {}),
        status: "applied",
        ...(job ? { jobStatus: job.status } : {}),
        ...(applied.state ? { state: applied.state } : {}),
        ...(applied.instanceId ? { instanceId: applied.instanceId } : {}),
      };
    },
  );

  register(
    "ptpp.search.display",
    "action",
    "调整已打开搜索结果页的列、排序和分页显示；不更改全局配置。指定的搜索任务会在应用成功后同步排序，过滤条件沿用该页面当前条件。",
    objectSchema({
      jobId: idSchema,
      instanceId: idSchema,
      columns: { type: "array", items: { type: "string", enum: [...SEARCH_COLUMNS] }, maxItems: SEARCH_COLUMNS.length },
      sort: sortSchema,
      page: { type: "integer", minimum: 1, maximum: 100_000 },
      itemsPerPage: { type: "integer", enum: [...SEARCH_PAGE_SIZES] },
    }),
    async (input) => {
      const value = record(input, ["jobId", "instanceId", "columns", "sort", "page", "itemsPerPage"]);
      const explicitJobId = value.jobId === undefined ? undefined : text(value.jobId, 100, true)!;
      const instanceId = value.instanceId === undefined ? undefined : text(value.instanceId, 100, true)!;
      if (value.columns !== undefined && !Array.isArray(value.columns)) throw new Error("Invalid columns");
      const columns = value.columns === undefined ? undefined : normalizeSearchColumns(value.columns as string[]);
      const nextSort = value.sort === undefined ? undefined : sort(value.sort);
      const page = value.page === undefined ? undefined : integer(value.page, 1, 1, 100_000);
      if (value.itemsPerPage !== undefined && !(SEARCH_PAGE_SIZES as readonly unknown[]).includes(value.itemsPerPage)) {
        throw new Error("Unsupported search page size");
      }
      const itemsPerPage = value.itemsPerPage as 10 | 25 | 50 | undefined;
      if (!options.view) return { status: "not_open" };
      const resolution = options.view.resolve({
        ...(instanceId ? { instanceId } : {}),
        ...(explicitJobId ? { jobId: explicitJobId } : {}),
      });
      if (resolution.status !== "found") return { status: resolution.status };
      const target = resolution.target;
      const linkedJobId = target.jobId;
      let job: SearchJob | undefined;
      if (linkedJobId && nextSort) {
        try {
          job = jobById(linkedJobId);
        } catch {
          job = undefined;
        }
      }
      const patch: IMcpSearchViewPatch = {
        ...(columns ? { columns } : {}),
        ...(nextSort ? { sort: nextSort } : {}),
        ...(page !== undefined ? { page } : {}),
        ...(itemsPerPage !== undefined ? { itemsPerPage } : {}),
      };
      if (job && nextSort) patch.presentation = presentationPayload(job, target.filters ?? job.filters, nextSort);
      const applied = await options.view.apply(target, patch);
      if (applied.status !== "applied") return { status: applied.status, ...(applied.instanceId ? { instanceId: applied.instanceId } : {}) };
      if (job && nextSort) job.sort = nextSort;
      return {
        ...(job ? summary(job) : {}),
        status: "applied",
        ...(job ? { jobStatus: job.status } : {}),
        ...(applied.state ? { state: applied.state } : {}),
        ...(applied.instanceId ? { instanceId: applied.instanceId } : {}),
      };
    },
  );

  register(
    "ptpp.search.status",
    "query",
    "读取搜索进度；running 表示仍在检索，不能将暂时无结果当作最终无结果。",
    objectSchema({ jobId: idSchema }, ["jobId"]),
    async (input) => summary(jobById(record(input, ["jobId"]).jobId)),
  );

  register(
    "ptpp.search.results",
    "query",
    "分页读取并筛选已有搜索结果，不重新请求站点。默认保留该任务上次的筛选/排序；传 filters:{} 清除筛选。仅匹配标题/副标题/标签已提供的信息，不猜测缺失属性。",
    objectSchema(
      {
        jobId: idSchema,
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        filters: filtersSchema,
        sort: sortSchema,
      },
      ["jobId"],
    ),
    async (input) => {
      const value = record(input, ["jobId", "offset", "limit", "filters", "sort"]);
      const job = jobById(value.jobId);
      const offset = integer(value.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = integer(value.limit, 10, 1, 50);
      if (value.filters !== undefined) job.filters = filters(value.filters);
      if (value.sort !== undefined) job.sort = sort(value.sort);
      const items = sortSearchRows(
        job.internalResults
          .map((entry, index) => ({
            ...entry.raw,
            site: entry.siteId,
            status: entry.raw.status ?? ETorrentStatus.unknown,
            publicRow: job.results[index],
          }))
          .filter((row) => matches(row, job.filters)),
        job.sort,
      ).map(({ publicRow }) => publicRow);
      return {
        ...summary(job),
        items: items.slice(offset, offset + limit),
        total: items.length,
        unfilteredTotal: job.results.length,
        offset,
        limit,
        ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}),
        failures: job.failures,
      };
    },
  );

  register(
    "ptpp.search.cancel",
    "action",
    "取消已有搜索的排队任务并忽略迟到结果；已经发往站点的请求可能仍会完成，不执行下载。",
    objectSchema({ jobId: idSchema }, ["jobId"]),
    async (input) => {
      const value = record(input, ["jobId"]);
      const job = jobById(value.jobId);
      const inFlightMayComplete = job.status === "running" && job.queue.pending > 0;
      if (job.status === "running") {
        job.status = "cancelled";
        job.queue.clear();
      }
      return { ...summary(job), inFlightMayComplete };
    },
  );

  for (const action of ["pause", "resume"] as const) {
    register(
      `ptpp.search.${action}`,
      "action",
      action === "pause" ? "暂停搜索队列；不会取消已经发往站点的请求。" : "继续已暂停的搜索队列。",
      objectSchema({ jobId: idSchema }, ["jobId"]),
      async (input) => {
        const value = record(input, ["jobId"]);
        const job = jobById(value.jobId);
        if (job.status === "running") {
          if (action === "pause") job.queue.pause();
          else job.queue.start();
        }
        return { ...summary(job), action };
      },
    );
  }

  register(
    "ptpp.search.retry",
    "action",
    "重新执行一个已完成或部分失败的搜索；可只重试失败站点，不会混入原任务结果。",
    objectSchema({ jobId: idSchema, failedOnly: { type: "boolean" } }, ["jobId"]),
    async (input) => {
      const value = record(input, ["jobId", "failedOnly"]);
      const job = jobById(value.jobId);
      if (job.status === "running") {
        throw new Error("Search is still running; cancel it or wait for it to finish before retrying");
      }
      const failedOnly = value.failedOnly === true;
      const failedSiteIds = [
        ...new Set(job.failures.map((item) => (typeof item.siteId === "string" ? item.siteId : "")).filter(Boolean)),
      ];
      if (failedOnly && failedSiteIds.length === 0) {
        return { status: "no_change", previousJobId: job.jobId, reason: "no_failed_sites" };
      }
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
    },
  );

  const consumePresentation = async (
    token: string,
  ): Promise<IMcpSearchPresentationPayload | { status: "pending" | "expired" } | undefined> => {
    prune();
    const presentation = presentations.get(token);
    if (!presentation) return { status: "expired" };
    const job = jobs.get(presentation.jobId);
    if (!job) {
      presentations.delete(token);
      return { status: "expired" };
    }
    if (job.status === "running") return { status: "pending" };
    presentations.delete(token);
    return presentationPayload(job, presentation.filters, presentation.sort, token);
  };

  return { descriptors, handlers, consumePresentation };
}
