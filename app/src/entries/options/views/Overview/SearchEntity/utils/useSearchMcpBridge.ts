import { computed, markRaw, nextTick, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from "vue";
import type { Router, RouteLocationNormalizedLoaded } from "vue-router";
import type { DataTableHeader } from "vuetify";
import { ETorrentStatus } from "@ptd/site";

import { sendMessage } from "@/messages.ts";
import type { ISearchResultTorrent } from "@/shared/types.ts";
import type { IMcpSearchPresentationPayload } from "@/shared/mcpBridge.ts";
import { matchesSearchFilters, type SearchFilters, type SearchPageSize } from "@/shared/searchView.ts";
import { persistCurrentTabSearchRuntimeSession } from "@/shared/searchRuntimeSession.ts";
import { createAiPageContextSession } from "@/options/utils/aiContext.ts";
import { createMcpSearchViewClient } from "@/options/utils/mcpSearchViewClient.ts";
import type { useConfigStore } from "@/options/stores/config.ts";
import type { useRuntimeStore } from "@/options/stores/runtime.ts";

const mcpStructuredFilterKeys = [
  "statuses",
  "minTime",
  "maxTime",
  "minCompleted",
  "maxCompleted",
  "minSeeders",
  "maxSeeders",
  "minLeechers",
  "maxLeechers",
  "minSize",
  "maxSize",
  "siteIds",
  "tags",
  "resolution",
  "source",
  "codec",
  "subtitle",
  "year",
  "season",
  "text",
  "excludeText",
] as const;

function projectViewFilters(filters: SearchFilters) {
  const projected: Record<string, string | number | boolean | null> = {};
  for (const key of mcpStructuredFilterKeys) {
    const value = filters[key];
    if (value === undefined) continue;
    projected[key] = Array.isArray(value) ? JSON.stringify(value) : (value as string | number | boolean | null);
  }
  return projected;
}

interface IUseSearchMcpBridgeOptions {
  t: (key: string, params?: Record<string, unknown>) => string;
  router: Router;
  route: RouteLocationNormalizedLoaded;
  configStore: ReturnType<typeof useConfigStore>;
  runtimeStore: ReturnType<typeof useRuntimeStore>;
  tableSelectedRaw: Ref<ISearchResultTorrent[]>;
  selectedTorrentTitles: ComputedRef<string[]>;
  tablePage: Ref<number>;
  mcpViewColumns: Ref<string[] | undefined>;
  getTableHeaders: () => DataTableHeader[];
  tableFilterRef: Ref<string>;
  tableFilterFn: (value: unknown, query: string, item?: { raw: ISearchResultTorrent }) => boolean;
  buildAdvanceItemPropsFn: () => void;
  clearTableFilterFn: () => void;
  beginSearchRun: () => number;
}

export function useSearchMcpBridge({
  t,
  router,
  route,
  configStore,
  runtimeStore,
  tableSelectedRaw,
  selectedTorrentTitles,
  tablePage,
  mcpViewColumns,
  getTableHeaders,
  tableFilterRef,
  tableFilterFn,
  buildAdvanceItemPropsFn,
  clearTableFilterFn,
  beginSearchRun,
}: IUseSearchMcpBridgeOptions) {
  const presentationSort = ref<Array<{ key: string; order: "asc" | "desc" }> | undefined>();
  const mcpViewItemsPerPage = ref<SearchPageSize | undefined>();
  const mcpViewFilters = ref<SearchFilters>({});
  const ordinaryViewActive = ref(false);
  let presentationTimer: ReturnType<typeof setTimeout> | undefined;
  let presentationGeneration = 0;
  const waitingForMcpPresentation = ref(false);

  const searchItemsPerPage = computed<SearchPageSize>(() => {
    const value = mcpViewItemsPerPage.value ?? configStore.tableBehavior.SearchEntity.itemsPerPage ?? 10;
    return value >= 50 ? 50 : value >= 25 ? 25 : 10;
  });

  const effectiveSearchResults = computed<ISearchResultTorrent[]>(() => {
    const results: ISearchResultTorrent[] = runtimeStore.search.searchResult;
    if (runtimeStore.search.mcpSource || !ordinaryViewActive.value) return results;
    return results.filter((item) => matchesSearchFilters(item as unknown as Record<string, unknown>, mcpViewFilters.value));
  });

  const visibleMcpResults = computed<ISearchResultTorrent[]>(() => {
    const results = effectiveSearchResults.value;
    if (!tableFilterRef.value) return results;
    return results.filter((item) => {
      try {
        return tableFilterFn(undefined, tableFilterRef.value ?? "", { raw: item });
      } catch {
        return false;
      }
    });
  });

  // Keep AI context deliberately narrower than the table rows: links, ids and
  // downloader metadata must never leave the extension. When nothing is
  // selected, use only the first page-sized slice so a large result set stays
  // responsive and bounded.
  const aiTorrentResults = computed(() => {
    const source =
      tableSelectedRaw.value.length > 0
        ? tableSelectedRaw.value
        : runtimeStore.search.mcpSource || ordinaryViewActive.value
          ? visibleMcpResults.value
          : (runtimeStore.search.searchResult as ISearchResultTorrent[]);
    return source.slice(0, 30).map((item) => ({
      site: item.site,
      title: item.title,
      subTitle: item.subTitle,
      category: item.category,
      size: item.size,
      seeders: item.seeders,
      leechers: item.leechers,
      completed: item.completed,
      comments: item.comments,
      tags: item.tags?.map((tag) => tag.name).slice(0, 12),
    }));
  });

  const aiContextSession = createAiPageContextSession("SearchEntity");
  const mcpViewInstanceId = aiContextSession.instanceId;

  const mcpTableState = computed(() => {
    const source = runtimeStore.search.mcpSource;
    const filters = { ...projectViewFilters(source?.filters ?? mcpViewFilters.value) };
    if (tableFilterRef.value) filters.query = tableFilterRef.value;
    return {
      route: "SearchEntity",
      visible: true,
      jobId: source?.jobId,
      selectionIds: tableSelectedRaw.value.flatMap(({ uniqueId }) => {
        if (!source) return [uniqueId];
        const resultRef = source.refsByRow[uniqueId];
        return resultRef ? [resultRef] : [];
      }),
      filters: Object.keys(filters).length ? filters : undefined,
      sortBy:
        presentationSort.value ??
        (source?.sort ? [{ key: source.sort.field, order: source.sort.direction }] : configStore.tableBehavior.SearchEntity.sortBy),
      page: tablePage.value,
      itemsPerPage: searchItemsPerPage.value,
      columns: getTableHeaders().flatMap(({ key }) => (typeof key === "string" ? [key] : [])),
      resultCount:
        runtimeStore.search.mcpSource || ordinaryViewActive.value
          ? visibleMcpResults.value.length
          : runtimeStore.search.searchResult.length,
      totalResults: source?.totalResults ?? runtimeStore.search.searchResult.length,
      presentationTruncated: source?.presentationTruncated,
      jobTruncated: source?.jobTruncated,
    };
  });

  function installMcpPresentation(payload: IMcpSearchPresentationPayload, preserveSelection = true) {
    ordinaryViewActive.value = false;
    const sameJob = runtimeStore.search.mcpSource?.jobId === payload.jobId;
    const previouslySelected = preserveSelection
      ? new Set(tableSelectedRaw.value.map(({ uniqueId }) => uniqueId))
      : new Set<string>();
    const refsByRow: Record<string, string> = {};
    const searchResult = payload.searchResult.map(({ resultRef, ...item }) => {
      const site = typeof item.site === "string" ? item.site : "unknown";
      const id = typeof item.id === "string" || typeof item.id === "number" ? item.id : resultRef;
      const uniqueId = typeof item.uniqueId === "string" ? item.uniqueId : `${site}-${id}`;
      const solutionId = typeof item.solutionId === "string" ? item.solutionId : payload.solutionId;
      refsByRow[uniqueId] = resultRef;
      return {
        ...item,
        site,
        id,
        uniqueId,
        solutionId,
        solutionKey: typeof item.solutionKey === "string" ? item.solutionKey : `${site}|$|${solutionId}`,
        status: item.status ?? ETorrentStatus.unknown,
      } as ISearchResultTorrent;
    });
    runtimeStore.search = {
      ...(sameJob ? runtimeStore.search : {}),
      isSearching: false,
      startAt: sameJob ? runtimeStore.search.startAt : payload.createdAt,
      endAt: sameJob ? runtimeStore.search.endAt : Date.now(),
      searchKey: payload.keyword,
      searchPlanKey: payload.solutionId,
      movieIdentity: payload.movieIdentity ?? (sameJob ? runtimeStore.search.movieIdentity : undefined),
      searchPlan: (payload.searchPlan ?? {}) as unknown as ReturnType<typeof useRuntimeStore>["search"]["searchPlan"],
      searchResult: searchResult.map((item) => markRaw(item)),
      mcpSource: {
        jobId: payload.jobId,
        refsByRow,
        filters: payload.filters ?? {},
        sort: payload.sort,
        totalResults: payload.totalResults,
        presentationTruncated: payload.presentationTruncated,
        jobTruncated: payload.jobTruncated,
      },
    };
    tableSelectedRaw.value = searchResult.filter(({ uniqueId }) => previouslySelected.has(uniqueId));
    tablePage.value = Math.max(1, Math.min(tablePage.value, Math.ceil(searchResult.length / searchItemsPerPage.value) || 1));
    mcpViewFilters.value = payload.filters ?? {};
    presentationSort.value = payload.sort?.field
      ? [{ key: payload.sort.field, order: payload.sort.direction ?? "desc" }]
      : undefined;
    buildAdvanceItemPropsFn();
    void persistCurrentTabSearchRuntimeSession(runtimeStore);
  }

  const mcpSearchViewClient = createMcpSearchViewClient(mcpViewInstanceId, async (patch, expectedJobId) => {
    const source = runtimeStore.search.mcpSource;
    if (expectedJobId ? source?.jobId !== expectedJobId : Boolean(source)) return undefined;
    if (source && patch.filters && !patch.presentation) return undefined;
    if (patch.presentation) {
      if (!source || patch.presentation.jobId !== source.jobId || patch.presentation.jobId !== expectedJobId) return undefined;
      const previousSourceSort = source.sort;
      const previousSortBy = presentationSort.value;
      installMcpPresentation(patch.presentation);
      if (!patch.sort) {
        runtimeStore.search.mcpSource!.sort = previousSourceSort;
        presentationSort.value = previousSortBy;
      }
    }
    if (patch.filters) {
      mcpViewFilters.value = patch.filters;
      ordinaryViewActive.value = !source;
      if (source) source.filters = patch.filters;
      if (!source) tablePage.value = patch.page ?? 1;
    }
    if (patch.sort) {
      if (source) source.sort = patch.sort;
      presentationSort.value = [{ key: patch.sort.field, order: patch.sort.direction }];
    }
    if (patch.columns) mcpViewColumns.value = patch.columns;
    if (patch.itemsPerPage) mcpViewItemsPerPage.value = patch.itemsPerPage;
    if (patch.page) {
      tablePage.value = Math.min(patch.page, Math.max(1, Math.ceil(effectiveSearchResults.value.length / searchItemsPerPage.value)));
    }
    if (patch.filters && !source) {
      const visibleIds = new Set(effectiveSearchResults.value.map(({ uniqueId }) => uniqueId));
      tableSelectedRaw.value = tableSelectedRaw.value.filter(({ uniqueId }) => visibleIds.has(uniqueId));
    }
    await nextTick();
    return mcpTableState.value;
  });

  // Publish AI context and table state together so updates never hide each other.
  watch(
    [() => runtimeStore.search.searchKey, selectedTorrentTitles, aiTorrentResults, mcpTableState, () => configStore.lang],
    () => {
      aiContextSession.set(
        {
          context: {
            searchKey: runtimeStore.search.searchKey,
            torrentTitles: selectedTorrentTitles.value,
            torrentResults: aiTorrentResults.value,
          },
          suggestions: [
            tableSelectedRaw.value.length
              ? t("aiAssistant.suggestions.searchSelected", { count: tableSelectedRaw.value.length })
              : t("aiAssistant.suggestions.searchResults"),
            t("aiAssistant.suggestions.searchResources"),
          ],
        }, mcpTableState.value);
    },
    { deep: true, immediate: true },
  );

  watch(
    mcpTableState,
    (state) => {
      const privateFilters = runtimeStore.search.mcpSource?.filters ?? mcpViewFilters.value;
      mcpSearchViewClient.publishState(state, privateFilters);
    },
    { deep: true, immediate: true },
  );

  function cancelPendingPresentation() {
    waitingForMcpPresentation.value = false;
    presentationGeneration++;
    if (presentationTimer) clearTimeout(presentationTimer);
  }

  onBeforeUnmount(() => {
    aiContextSession.clear();
    mcpSearchViewClient.dispose();
    cancelPendingPresentation();
  });

  async function consumeMcpPresentation(token: string, attempt = 0) {
    const generation = attempt === 0 ? ++presentationGeneration : presentationGeneration;
    if (attempt === 0) {
      waitingForMcpPresentation.value = true;
      if (presentationTimer) clearTimeout(presentationTimer);
    }
    let result: unknown;
    try {
      result = await sendMessage("consumeMcpSearchPresentation", token);
    } catch {
      if (generation !== presentationGeneration) return;
      waitingForMcpPresentation.value = false;
      runtimeStore.showSnakebar("无法读取 AI 搜索结果，请重试", { color: "warning" });
      await router.replace({ name: "SearchEntity" });
      return;
    }
    if (generation !== presentationGeneration) return;
    if (result && typeof result === "object" && "status" in result && result.status === "pending") {
      if (attempt < 580) presentationTimer = setTimeout(() => void consumeMcpPresentation(token, attempt + 1), 500);
      else {
        waitingForMcpPresentation.value = false;
        runtimeStore.showSnakebar("AI 搜索尚未完成，请稍后重新展示结果", { color: "warning" });
        await router.replace({ name: "SearchEntity" });
      }
      return;
    }
    waitingForMcpPresentation.value = false;
    if (!result || typeof result !== "object" || !Array.isArray((result as IMcpSearchPresentationPayload).searchResult)) {
      runtimeStore.showSnakebar("AI 搜索结果已过期或已展示，请重新搜索", { color: "warning" });
      await router.replace({ name: "SearchEntity" });
      return;
    }
    const payload = result as IMcpSearchPresentationPayload;
    beginSearchRun();
    clearTableFilterFn();
    mcpViewColumns.value = undefined;
    mcpViewItemsPerPage.value = undefined;
    tableSelectedRaw.value = [];
    tablePage.value = 1;
    installMcpPresentation(payload, false);
    if (payload.presentationTruncated || payload.jobTruncated) {
      runtimeStore.showSnakebar(
        `结果较多，当前页面展示 ${runtimeStore.search.searchResult.length} 条（匹配 ${payload.totalResults ?? runtimeStore.search.searchResult.length} 条${payload.jobTruncated ? "，搜索任务自身也已截断" : ""}）`,
        { color: "info" },
      );
    }
    // Clear the one-time token only after the in-memory result is installed.
    if (route.query.mcpPresentation === token) await router.replace({ name: "SearchEntity" });
  }

  function resetSearchViewOverrides() {
    mcpViewColumns.value = undefined;
    mcpViewItemsPerPage.value = undefined;
    mcpViewFilters.value = {};
    ordinaryViewActive.value = false;
    presentationSort.value = undefined;
  }

  return {
    presentationSort,
    mcpViewColumns,
    mcpViewItemsPerPage,
    mcpViewFilters,
    ordinaryViewActive,
    waitingForMcpPresentation,
    searchItemsPerPage,
    effectiveSearchResults,
    visibleMcpResults,
    mcpViewInstanceId,
    consumeMcpPresentation,
    cancelPendingPresentation,
    resetSearchViewOverrides,
  };
}
