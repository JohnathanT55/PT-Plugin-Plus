<script setup lang="ts">
import { computed, markRaw, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { useDisplay, type DataTableHeader } from "vuetify";
import { EResultParseStatus, ETorrentStatus } from "@ptd/site";

import { useMetadataStore } from "@/options/stores/metadata.ts";
import { useConfigStore } from "@/options/stores/config.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { sendMessage } from "@/messages.ts";
import { formatDate, formatSize, formatTimeAgo } from "@/options/utils.ts";
import type { ISearchResultTorrent } from "@/shared/types.ts";
import type { IMcpSearchPresentationPayload } from "@/shared/mcpBridge.ts";
import { compareSearchValues, matchesSearchFilters, type SearchFilters, type SearchPageSize, type SearchSort } from "@/shared/searchView.ts";

import SiteName from "@/options/components/SiteName.vue";
import SiteFavicon from "@/options/components/SiteFavicon/Index.vue";
import TorrentTitleTd from "@/options/components/TorrentTitleTd.vue";
import ResponsiveDataTable from "@/options/components/ResponsiveDataTable.vue";

import ActionTd from "./ActionTd.vue";
import TorrentProcessTd from "./TorrentProcessTd.vue";
import QuickFilterNotice from "./QuickFilterNotice.vue";
import SearchStatusDialog from "./SearchStatusDialog.vue";
import SaveSnapshotDialog from "./SaveSnapshotDialog.vue";
import AdvanceFilterGenerateDialog from "./AdvanceFilterGenerateDialog.vue";
import MovieInfoCard from "./MovieInfoCard.vue";
import { createAiPageContextSession } from "@/options/utils/aiContext.ts";
import { persistCurrentTabSearchRuntimeSession } from "@/shared/searchRuntimeSession.ts";
import { createMcpSearchViewClient } from "@/options/utils/mcpSearchViewClient.ts";

// 主要助手方法
import { tableCustomFilter } from "./utils/filter";
import {
  beginSearchRun,
  doSearch,
  isCurrentSearchRun,
  retrySearch,
  searchPlanStatus,
  searchQueue,
} from "./utils/search";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const configStore = useConfigStore();
const metadataStore = useMetadataStore();
const runtimeStore = useRuntimeStore();
const display = useDisplay();

const showAdvanceFilterGenerateDialog = ref<boolean>(false);
const showSearchStatusDialog = ref<boolean>(false);
const showSaveSnapshotDialog = ref<boolean>(false);
const presentationSort = ref<Array<{ key: string; order: "asc" | "desc" }> | undefined>();
const mcpViewColumns = ref<string[] | undefined>();
const mcpViewItemsPerPage = ref<SearchPageSize | undefined>();
const mcpViewFilters = ref<SearchFilters>({});
const ordinaryViewActive = ref(false);
const searchItemsPerPage = computed<SearchPageSize>(() => {
  const value = mcpViewItemsPerPage.value ?? configStore.tableBehavior.SearchEntity.itemsPerPage ?? 10;
  return value >= 50 ? 50 : value >= 25 ? 25 : 10;
});
const tablePage = ref(1);
let presentationTimer: ReturnType<typeof setTimeout> | undefined;
let presentationGeneration = 0;
const waitingForMcpPresentation = ref(false);

const fullTableHeader = computed(
  () =>
    [
      { title: t("common.site"), key: "site", align: "center", props: { disabled: true } },
      {
        title: t("SearchEntity.index.table.title"),
        key: "title",
        align: "start",
        minWidth: "clamp(18rem, 28vw, 26rem)",
        ...(configStore.searchEntifyControl.limitTorrentTitleTdWidth || display.smAndDown.value
          ? { maxWidth: "32vw" }
          : {}),
        props: { disabled: true },
      },
      { title: t("SearchEntity.index.table.category"), key: "category", align: "center" },
      { title: t("SearchEntity.index.table.size"), key: "size", align: "end" },
      { title: t("SearchEntity.index.table.seeders"), key: "seeders", align: "end" },
      { title: t("SearchEntity.index.table.leechers"), key: "leechers", align: "end" },
      { title: t("SearchEntity.index.table.completed"), key: "completed", align: "end" },
      { title: t("SearchEntity.index.table.comments"), key: "comments", align: "end" },
      { title: t("SearchEntity.index.table.time"), key: "time", align: "center" },
      {
        title: t("common.action"),
        key: "action",
        align: "center",
        fixed: "end",
        width: "11rem",
        minWidth: "11rem",
        sortable: false,
        headerProps: { class: "ptpp-search-action-column" },
        cellProps: { class: "ptpp-search-action-column" },
        props: { disabled: true },
      },
    ] as (DataTableHeader & { props?: any })[],
);

const tableHeader = computed(() => {
  const selectedColumns = mcpViewColumns.value;
  return fullTableHeader.value.filter(
    (item) => item?.props?.disabled || (selectedColumns ?? configStore.tableBehavior.SearchEntity.columns!).includes(item.key!),
  ) as DataTableHeader[];
});

const {
  tableFilterRef,
  tableWaitFilterRef,
  tableFilterFn,
  buildAdvanceItemPropsFn,
  buildFilterDictFn,
  clearTableFilterFn,
} = tableCustomFilter;

// 使用 shallowRef 优化：种子对象数组不需要深度响应式，提升性能
const tableSelectedRaw = shallowRef<ISearchResultTorrent[]>([]);
const selectedTorrentIds = computed(() => new Set(tableSelectedRaw.value.map((torrent) => torrent.uniqueId)));
const selectedTorrentTitles = computed(() =>
  tableSelectedRaw.value
    .map((torrent) => torrent.title)
    .filter((title): title is string => Boolean(title))
    .slice(0, 20),
);
const effectiveSearchResults = computed(() => {
  const results = runtimeStore.search.searchResult;
  if (runtimeStore.search.mcpSource || !ordinaryViewActive.value) return results;
  const structured = results.filter((item) => matchesSearchFilters(item, mcpViewFilters.value));
  return structured;
});
const visibleMcpResults = computed(() => {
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
// downloader metadata must never leave the extension.  When nothing is
// selected, use only the first page-sized slice so a large result set stays
// responsive and bounded.
const aiTorrentResults = computed(() => {
  const source = tableSelectedRaw.value.length > 0
    ? tableSelectedRaw.value
    : runtimeStore.search.mcpSource || ordinaryViewActive.value ? visibleMcpResults.value : runtimeStore.search.searchResult;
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

const aiContextKey = "SearchEntity";
const aiContextSession = createAiPageContextSession(aiContextKey);
const mcpViewInstanceId = aiContextSession.instanceId;
const mcpStructuredFilterKeys = [
  "statuses", "minTime", "maxTime", "minCompleted", "maxCompleted",
  "minSeeders", "maxSeeders", "minLeechers", "maxLeechers", "minSize", "maxSize",
  "siteIds", "tags", "resolution", "source", "codec", "subtitle", "year", "season",
  "text", "excludeText",
] as const;
function projectViewFilters(filters: SearchFilters) {
  const projected: Record<string, string | number | boolean | null> = {};
  for (const key of mcpStructuredFilterKeys) {
    const value = filters[key];
    if (value === undefined) continue;
    projected[key] = Array.isArray(value) ? JSON.stringify(value) : value as string | number | boolean | null;
  }
  return projected;
}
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
    sortBy: presentationSort.value ?? (source?.sort ? [{ key: source.sort.field, order: source.sort.direction }] : configStore.tableBehavior.SearchEntity.sortBy),
    page: tablePage.value,
    itemsPerPage: searchItemsPerPage.value,
    columns: tableHeader.value.flatMap(({ key }) => (typeof key === "string" ? [key] : [])),
    resultCount: runtimeStore.search.mcpSource || ordinaryViewActive.value ? visibleMcpResults.value.length : runtimeStore.search.searchResult.length,
    totalResults: source?.totalResults ?? runtimeStore.search.searchResult.length,
    presentationTruncated: source?.presentationTruncated,
    jobTruncated: source?.jobTruncated,
  };
});

function installMcpPresentation(payload: IMcpSearchPresentationPayload, preserveSelection = true) {
  ordinaryViewActive.value = false;
  const sameJob = runtimeStore.search.mcpSource?.jobId === payload.jobId;
  const previouslySelected = preserveSelection ? new Set(tableSelectedRaw.value.map(({ uniqueId }) => uniqueId)) : new Set<string>();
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
    searchPlan: (payload.searchPlan ?? {}) as any,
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
  if (patch.page) tablePage.value = Math.min(patch.page, Math.max(1, Math.ceil(effectiveSearchResults.value.length / searchItemsPerPage.value)));
  if (patch.filters && !source) {
    const visibleIds = new Set(effectiveSearchResults.value.map(({ uniqueId }) => uniqueId));
    tableSelectedRaw.value = tableSelectedRaw.value.filter(({ uniqueId }) => visibleIds.has(uniqueId));
  }
  await nextTick();
  return mcpTableState.value;
});

// These projections replace the whole registration. Publish them together
// so table updates cannot hide the AI context (or vice versa).
watch(
  [() => runtimeStore.search.searchKey, selectedTorrentTitles, aiTorrentResults, mcpTableState, () => configStore.lang],
  () => {
    aiContextSession.set({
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
watch(mcpTableState, (state) => {
  const privateFilters = runtimeStore.search.mcpSource?.filters ?? mcpViewFilters.value;
  mcpSearchViewClient.publishState(state, privateFilters);
}, { deep: true, immediate: true });
onBeforeUnmount(() => {
  aiContextSession.clear();
  mcpSearchViewClient.dispose();
  presentationGeneration++;
  if (presentationTimer) clearTimeout(presentationTimer);
});

async function consumeMcpPresentation(token: string, attempt = 0) {
  const generation = attempt === 0 ? ++presentationGeneration : presentationGeneration;
  if (attempt === 0) {
    waitingForMcpPresentation.value = true;
    if (presentationTimer) clearTimeout(presentationTimer);
  }
  let result;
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
    runtimeStore.showSnakebar(`结果较多，当前页面展示 ${runtimeStore.search.searchResult.length} 条（匹配 ${payload.totalResults ?? runtimeStore.search.searchResult.length} 条${payload.jobTruncated ? "，搜索任务自身也已截断" : ""}）`, { color: "info" });
  }
  // Clear the one-time token only after the in-memory result is installed.
  // The route watcher may invalidate the presentation generation while the
  // URL changes, but it must not race the state assignment above.
  if (route.query.mcpPresentation === token) await router.replace({ name: "SearchEntity" });
}
function searchResultRowProps({ item }: { item: ISearchResultTorrent }) {
  const selected = selectedTorrentIds.value.has(item.uniqueId);
  return {
    class: selected ? "ptpp-selected-row" : undefined,
    "aria-selected": selected ? "true" : "false",
  };
}

watch(
  () => route.query,
  (newParams, oldParams) => {
    if (newParams.mcpPresentation) {
      void consumeMcpPresentation(String(newParams.mcpPresentation));
    } else if (newParams.snapshot) {
      waitingForMcpPresentation.value = false;
      ordinaryViewActive.value = false;
      mcpViewColumns.value = undefined;
      mcpViewItemsPerPage.value = undefined;
      mcpViewFilters.value = {};
      presentationSort.value = undefined;
      presentationGeneration++;
      if (presentationTimer) clearTimeout(presentationTimer);
      const snapshotRunId = beginSearchRun();
      tableSelectedRaw.value = [];
      tablePage.value = 1;
      metadataStore.getSearchSnapshotData(newParams.snapshot as string).then((data) => {
        if (!data || !isCurrentSearchRun(snapshotRunId)) return;
        runtimeStore.search = { ...data, snapshot: newParams.snapshot as string };
        // 如果启用了快速站点筛选，则重置一下筛选器，以防止快速站点筛选中无站点数据
        if (configStore.searchEntity.quickSiteFilter) {
          buildAdvanceItemPropsFn();
        }
      });
    } else {
      waitingForMcpPresentation.value = false;
      presentationGeneration++;
      if (presentationTimer) clearTimeout(presentationTimer);
      if (
        newParams.flush ||
        (newParams.search && newParams.search != oldParams?.search) ||
        (newParams.plan && newParams.plan != oldParams?.plan)
      ) {
        const searchKey = (newParams.search as string) ?? "";
        ordinaryViewActive.value = false;
        mcpViewColumns.value = undefined;
        mcpViewItemsPerPage.value = undefined;
        mcpViewFilters.value = {};
        presentationSort.value = undefined;
        const searchPlanKey = (newParams.plan as string) ?? "default";
        // 清理已选择项 （ #622 ）
        tableSelectedRaw.value = [];
        tablePage.value = 1;
        // 搜索词只用路由完成当次页面内交接。立即替换为无敏感参数的 URL，
        // 避免普通搜索词进入浏览器历史或会话恢复数据。快照 ID 属于用户主动持久化，不走此分支。
        void router.replace({ name: "SearchEntity" });
        // doSearch 会自动处理过滤器重置
        void doSearch(searchKey, searchPlanKey, true);
      }
    }
  },
  { immediate: true, deep: true },
);

const isSearchingParsed = ref<boolean>(searchQueue.isPaused);

function pauseSearchQueue() {
  console.log("pauseSearchQueue", searchQueue);
  searchQueue.pause();
  isSearchingParsed.value = true;
}

function startSearchQueue() {
  console.log("startSearchQueue", searchQueue);
  searchQueue.start();
  isSearchingParsed.value = false;
}

function cancelSearchQueue() {
  console.log("cancelSearchQueue", searchQueue);
  beginSearchRun(); // 清空搜索队列，并使已经发出的旧请求结果失效
  // 将搜索队列中状态设置为跳过
  for (const plan of Object.values(runtimeStore.search.searchPlan)) {
    if (plan.status === EResultParseStatus.waiting || plan.status === EResultParseStatus.working) {
      plan.status = EResultParseStatus.passParse;
      plan.statusMsg = "i18n.userCancel";
    }
  }

  runtimeStore.search.isSearching = false;
}

function resetSearchViewOverrides() {
  mcpViewColumns.value = undefined;
  mcpViewItemsPerPage.value = undefined;
  mcpViewFilters.value = {};
  ordinaryViewActive.value = false;
  presentationSort.value = undefined;
}

function retryCurrentSearch() {
  resetSearchViewOverrides();
  void doSearch(null as unknown as string, null as unknown as string, true);
}

const tableNonBooleanControlKey = ["maxTagCountBeforeGroup", "hiddenTagNames"];

// 过滤出表格控制中非布尔类型的键
const filteredTableBooleanControlKeys = computed(() => {
  return Object.keys(configStore.searchEntifyControl).filter(
    (key) => tableNonBooleanControlKey.indexOf(key) === -1,
  ) as (keyof typeof configStore.searchEntifyControl)[];
});

function updateSearchSort(value: any[]) {
  if (runtimeStore.search.mcpSource || ordinaryViewActive.value) {
    const first = value.find((item) => item.order !== false);
    if (first && ["title", "site", "category", "size", "seeders", "leechers", "completed", "comments", "time"].includes(first.key)) {
      presentationSort.value = [{ key: first.key, order: first.order === "asc" ? "asc" : "desc" }];
      if (runtimeStore.search.mcpSource) runtimeStore.search.mcpSource.sort = { field: first.key, direction: first.order === "asc" ? "asc" : "desc" } as SearchSort;
    }
    return;
  }
  presentationSort.value = undefined;
  configStore.updateTableBehavior("SearchEntity", "sortBy", value);
}

async function clearMcpFilters() {
  const instanceId = mcpViewInstanceId;
  if (!instanceId) return;
  try {
    const cleared = await sendMessage("clearMcpSearchViewFilter", { instanceId });
    if (!cleared) runtimeStore.showSnakebar(t("SearchEntity.index.mcpView.clearFailed"), { color: "warning" });
  } catch {
    runtimeStore.showSnakebar(t("SearchEntity.index.mcpView.clearFailed"), { color: "warning" });
  }
}

function onItemsPerPageUpdate(value: number) {
  if (runtimeStore.search.mcpSource || ordinaryViewActive.value) {
    mcpViewItemsPerPage.value = value <= 10 ? 10 : value <= 25 ? 25 : 50;
    tablePage.value = 1;
    return;
  }
  configStore.updateTableBehavior("SearchEntity", "itemsPerPage", value);
}

function onColumnsUpdate(value: string[]) {
  if (runtimeStore.search.mcpSource || ordinaryViewActive.value) {
    mcpViewColumns.value = value;
    return;
  }
  configStore.updateTableBehavior("SearchEntity", "columns", value);
}

const hiddenTagNamesText = computed({
  get: () => configStore.searchEntifyControl.hiddenTagNames.join("\n"),
  set: (val: string) => {
    configStore.searchEntifyControl.hiddenTagNames = val
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  },
});

const activeMcpFilterSummary = computed(() => {
  const filters = runtimeStore.search.mcpSource?.filters ?? (ordinaryViewActive.value ? mcpViewFilters.value : undefined);
  if (!filters) return [];
  const entries: string[] = [];
  const range = (label: string, min?: number, max?: number, format: (value: number) => string = String) => {
    if (min === undefined && max === undefined) return;
    entries.push(`${label}: ${min === undefined ? t("SearchEntity.index.mcpView.unbounded") : format(min)} – ${max === undefined ? t("SearchEntity.index.mcpView.unbounded") : format(max)}`);
  };
  const keyLabel = (key: string) => t(`SearchEntity.index.mcpView.${key}`);
  for (const key of ["text", "excludeText", "resolution", "source", "codec", "subtitle", "year", "season"] as const) {
    if (filters[key]) entries.push(`${keyLabel(key === "text" ? "includeText" : key)}: ${filters[key]}`);
  }
  for (const key of ["siteIds", "statuses", "tags"] as const) {
    const values = filters[key];
    if (values?.length) entries.push(`${keyLabel(key === "statuses" ? "status" : key)}: ${values.join("、")}`);
  }
  range(keyLabel("time"), filters.minTime, filters.maxTime, (value) => formatDate(value));
  range(keyLabel("size"), filters.minSize, filters.maxSize, (value) => String(formatSize(value)));
  range(keyLabel("completed"), filters.minCompleted, filters.maxCompleted);
  range(keyLabel("seeders"), filters.minSeeders, filters.maxSeeders);
  range(keyLabel("leechers"), filters.minLeechers, filters.maxLeechers);
  return entries;
});

const mcpCustomKeySort = computed(() => {
  const order = runtimeStore.search.mcpSource?.sort ?? (ordinaryViewActive.value && presentationSort.value?.[0]
    ? { field: presentationSort.value[0].key as SearchSort["field"], direction: presentationSort.value[0].order }
    : undefined);
  if (!order) return {};
  return {
    [order.field]: (left: unknown, right: unknown) => order.direction === "desc"
      ? compareSearchValues(right, left, "desc")
      : compareSearchValues(left, right, "asc"),
  };
});
</script>
<template>
  <MovieInfoCard
    :enabled="configStore.searchEntity.movieInfoCardEnabled"
    :identity="runtimeStore.search.movieIdentity"
  />

  <v-alert class="ptpp-search-status" type="info">
    <div class="ptpp-search-status-content">
      <div class="ptpp-search-status-text">
        <template v-if="waitingForMcpPresentation">
          {{ t("SearchEntity.index.alert.waitingForMcpPresentation") }}
        </template>
        <template v-else-if="runtimeStore.search.startAt === 0">
          {{ t("SearchEntity.index.alert.enterKeyword") }}
        </template>
        <template v-else-if="runtimeStore.search.isSearching">
          <template v-if="isSearchingParsed">
            {{ t("SearchEntity.index.alert.paused") }}
          </template>
          <template v-else-if="runtimeStore.search.searchResult.length > 0">
            {{ t("SearchEntity.index.alert.plan") }}
            [{{ metadataStore.getSearchSolutionName(runtimeStore.search.searchPlanKey) }}]，
            {{ t("SearchEntity.index.alert.keyword") }}
            [{{ runtimeStore.search.searchKey }}]，
            {{ t("SearchEntity.index.alert.searchProgress", [runtimeStore.search.searchResult.length]) }}
          </template>
          <template v-else>
            {{ t("SearchEntity.index.alert.searching") }}
          </template>
        </template>
        <template v-else>
          <template v-if="runtimeStore.search.snapshot">
            {{ t("SearchEntity.index.alert.snapshot") }}
            [{{ metadataStore.snapshots[runtimeStore.search.snapshot].name }}]，
          </template>
          <template v-else>
            {{ t("SearchEntity.index.alert.plan") }}
            [{{ metadataStore.getSearchSolutionName(runtimeStore.search.searchPlanKey) }}]，
          </template>
          {{ t("SearchEntity.index.alert.keyword") }}
          [{{ runtimeStore.search.searchKey }}]，
          {{ t("SearchEntity.index.alert.results", [runtimeStore.search.searchResult.length]) }}
          {{ t("SearchEntity.index.alert.duration", [(runtimeStore.searchCostTime / 1000).toFixed(1)]) }}
        </template>
      </div>

      <div v-if="!waitingForMcpPresentation && runtimeStore.search.startAt !== 0" class="ptpp-search-status-actions">
        <v-btn
          v-if="runtimeStore.search.isSearching && isSearchingParsed"
          :title="t('SearchEntity.index.action.start')"
          icon="mdi-play"
          size="small"
          variant="text"
          @click="startSearchQueue"
        />
        <v-btn
          v-if="runtimeStore.search.isSearching && !isSearchingParsed"
          :title="t('SearchEntity.index.action.pause')"
          icon="mdi-pause"
          size="small"
          variant="text"
          @click="pauseSearchQueue"
        />
        <v-btn
          v-if="runtimeStore.search.isSearching"
          :title="t('SearchEntity.index.action.cancel')"
          icon="mdi-cancel"
          size="small"
          variant="text"
          @click="cancelSearchQueue"
        />
        <v-btn
          v-else
          :disabled="isSearchingParsed"
          :title="t('SearchEntity.index.action.retry')"
          icon="mdi-cached"
          size="small"
          variant="text"
          @click="retryCurrentSearch"
        />
        <v-btn
          v-if="searchPlanStatus.error > 0"
          :title="t('SearchEntity.index.action.retryFailed')"
          icon="mdi-sync-alert"
          size="small"
          variant="text"
          @click="() => { resetSearchViewOverrides(); retrySearch(); }"
        />
        <v-btn
          :title="t('SearchEntity.index.alert.searchStatus')"
          class="ptpp-status-count"
          size="small"
          variant="text"
          @click="showSearchStatusDialog = true"
        >
          <template v-if="searchPlanStatus.success > 0">
            <v-icon class="mr-1" icon="mdi-check" size="x-small" />{{ searchPlanStatus.success }}
          </template>
          <template v-if="searchPlanStatus.error > 0">
            <v-icon class="ml-2 mr-1" icon="mdi-alert" size="x-small" />{{ searchPlanStatus.error }}
          </template>
          <template v-if="searchPlanStatus.queued > 0">
            <v-icon class="ml-2 mr-1" icon="mdi-clock" size="x-small" />{{ searchPlanStatus.queued }}
          </template>
        </v-btn>
      </div>
    </div>
  </v-alert>

  <v-card class="ptpp-search-card">
    <v-card-title class="ptpp-search-header">
      <div class="ptpp-result-filter-row">
        <QuickFilterNotice />

        <v-text-field
          v-model="tableWaitFilterRef"
          append-inner-icon="mdi-magnify"
          class="ptpp-result-filter"
          clearable
          density="compact"
          hide-details
          :label="t('SearchEntity.index.filterLabel')"
          prepend-inner-icon="mdi-filter"
          single-line
          variant="underlined"
          @click:prepend-inner="showAdvanceFilterGenerateDialog = true"
          @update:model-value="buildFilterDictFn"
        />
      </div>
    </v-card-title>

    <div class="ptpp-batch-toolbar">
      <template v-if="tableSelectedRaw.length > 0">
        <ActionTd
          :torrent-items="tableSelectedRaw"
          density="compact"
          show-favorite-btn
          show-keep-upload-btn
          show-labels
        />
      </template>

      <v-btn
        :disabled="runtimeStore.search.isSearching || runtimeStore.search.searchResult.length === 0"
        :title="t('SearchEntity.index.action.saveSnapshot')"
        class="ptpp-batch-extra ptpp-snapshot-button"
        color="cyan-darken-1"
        size="small"
        variant="elevated"
        @click="showSaveSnapshotDialog = true"
      >
        <v-icon icon="mdi-camera-plus" />
        <span class="ml-1">{{ t("SearchEntity.index.action.saveSnapshot") }}</span>
      </v-btn>

      <v-menu :close-on-content-click="false" location="bottom end">
        <template #activator="{ props }">
          <v-btn
            v-bind="props"
            :title="t('SearchEntity.index.action.displayPreferences')"
            class="ptpp-batch-extra ptpp-settings-button"
            color="blue"
            icon="mdi-cog"
            size="small"
            variant="elevated"
          />
        </template>

        <v-card class="ptpp-search-preferences" width="430">
          <v-list density="compact">
            <v-list-item v-for="item in filteredTableBooleanControlKeys" :key="item">
              <v-switch
                v-model="configStore.searchEntifyControl[item]"
                :label="t('SearchEntity.index.' + item)"
                color="success"
                density="compact"
                hide-details
                @click.stop
                @update:model-value="configStore.$save"
              />
            </v-list-item>

            <v-list-item v-if="configStore.searchEntifyControl.showTorrentTag">
              <v-textarea
                v-model="hiddenTagNamesText"
                :label="t('SetBase.searchEntity.hiddenTagNames')"
                clearable
                hide-details
                rows="4"
              />
            </v-list-item>

            <v-divider class="my-2" />

            <v-list-item>
              <v-combobox
                :model-value="mcpViewColumns ?? configStore.tableBehavior.SearchEntity.columns"
                :items="fullTableHeader"
                :label="t('MyData.index.selectColumns')"
                :return-object="false"
                chips
                density="compact"
                hide-details
                item-value="key"
                multiple
                prepend-inner-icon="mdi-filter-cog"
                @update:model-value="onColumnsUpdate"
              />
            </v-list-item>
          </v-list>
        </v-card>
      </v-menu>
    </div>

    <v-alert
      v-if="(runtimeStore.search.mcpSource || ordinaryViewActive) && (activeMcpFilterSummary.length || runtimeStore.search.mcpSource?.presentationTruncated || runtimeStore.search.mcpSource?.jobTruncated)"
      class="ptpp-mcp-search-summary"
      density="compact"
      type="info"
      variant="tonal"
    >
      <div class="ptpp-mcp-search-summary-content">
        <div class="ptpp-mcp-search-summary-text">
          <span v-if="activeMcpFilterSummary.length">{{ t("SearchEntity.index.mcpView.filteredCount", { visible: visibleMcpResults.length, total: runtimeStore.search.searchResult.length }) }}；</span>
          <span v-if="activeMcpFilterSummary.length">{{ t("SearchEntity.index.mcpView.filterSummary", { summary: activeMcpFilterSummary.join("；") }) }}</span>
          <span v-if="runtimeStore.search.mcpSource?.presentationTruncated || runtimeStore.search.mcpSource?.jobTruncated">
            {{ runtimeStore.search.mcpSource?.presentationTruncated ? t("SearchEntity.index.mcpView.truncated", { visible: runtimeStore.search.searchResult.length, total: runtimeStore.search.mcpSource?.totalResults ?? runtimeStore.search.searchResult.length }) : "" }}
            {{ runtimeStore.search.mcpSource?.jobTruncated ? t("SearchEntity.index.mcpView.jobTruncated") : "" }}
          </span>
        </div>
        <v-btn
          v-if="activeMcpFilterSummary.length"
          color="primary"
          density="compact"
          size="small"
          variant="text"
          @click="clearMcpFilters"
        >{{ t("SearchEntity.index.mcpView.clearFilters") }}</v-btn>
      </div>
    </v-alert>

    <ResponsiveDataTable
      action-key="action"
      :primary-keys="['site', 'title']"
      id="ptpp-search-entity-table"
      v-model="tableSelectedRaw"
      v-model:page="tablePage"
      :custom-filter="tableFilterFn"
      density="compact"
      :filter-keys="['uniqueId']"
      :headers="tableHeader"
      :items="effectiveSearchResults"
      :items-per-page="searchItemsPerPage"
      :items-per-page-options="[10, 25, 50]"
      :multi-sort="runtimeStore.search.mcpSource ? false : configStore.enableTableMultiSort"
      :search="tableFilterRef"
      :custom-key-sort="mcpCustomKeySort"
      :sort-by="presentationSort ?? (runtimeStore.search.mcpSource?.sort ? [{ key: runtimeStore.search.mcpSource.sort.field, order: runtimeStore.search.mcpSource.sort.direction }] : configStore.tableBehavior.SearchEntity.sortBy)"
      class="ptpp-search-entity-table table-header-no-wrap"
      hover
      item-value="uniqueId"
      return-object
      :row-props="searchResultRowProps"
      show-select
      :top-scrollbar-label="t('SearchEntity.index.horizontalScroll')"
      @update:itemsPerPage="onItemsPerPageUpdate"
      @update:sortBy="updateSearchSort"
    >
      <template #item.site="{ item }">
        <div class="d-flex flex-column align-center">
          <SiteFavicon :site-id="item.site" :size="configStore.searchEntifyControl.showSiteName ? 18 : 24" />
          <SiteName v-if="configStore.searchEntifyControl.showSiteName" :site-id="item.site" />
        </div>
      </template>

      <template #item.title="{ item }">
        <TorrentTitleTd :item="item" />
      </template>

      <template #item.size="{ item }">
        <v-container class="pa-0">
          <v-row no-gutters>
            <v-col class="pa-0">
              <span class="t_size text-no-wrap">{{ formatSize(item.size ?? 0) }}</span>
            </v-col>
          </v-row>
          <v-row v-if="item.status && (item.status as ETorrentStatus) !== ETorrentStatus.unknown" no-gutters>
            <v-col class="pa-0">
              <TorrentProcessTd :torrent="item" />
            </v-col>
          </v-row>
        </v-container>
      </template>

      <template #item.seeders="{ item }">
        <span class="t_seeders text-no-wrap">{{ item.seeders }}</span>
      </template>
      <template #item.leechers="{ item }">
        <span class="t_leechers text-no-wrap">{{ item.leechers }}</span>
      </template>
      <template #item.completed="{ item }">
        <span class="t_completed text-no-wrap">{{ item.completed }}</span>
      </template>
      <template #item.comments="{ item }">
        <span class="t_comments text-no-wrap">{{ item.comments }}</span>
      </template>

      <template #item.time="{ item }">
        <span class="t_time text-no-wrap" :title="item.time ? (formatDate(item.time) as string) : '-'">
          {{
            item.time
              ? configStore.searchEntifyControl.uploadAtFormatAsAlive
                ? formatTimeAgo(item.time)
                : formatDate(item.time)
              : "-"
          }}
        </span>
      </template>

      <template #item.action="{ item }">
        <ActionTd :torrent-items="[item]" density="compact" show-favorite-btn :show-keep-upload-btn="false" />
      </template>
    </ResponsiveDataTable>
  </v-card>

  <AdvanceFilterGenerateDialog v-model="showAdvanceFilterGenerateDialog" />
  <SearchStatusDialog v-model="showSearchStatusDialog" />
  <SaveSnapshotDialog v-model="showSaveSnapshotDialog" />
</template>

<style scoped lang="scss">
.ptpp-search-status {
  border-radius: 0;
  margin-bottom: 8px;
  padding: 8px 12px;
}

.ptpp-search-status-content {
  align-items: center;
  display: flex;
  gap: 12px;
  min-height: 32px;
}

.ptpp-search-status-text {
  flex: 1 1 auto;
  min-width: 0;
}

.ptpp-search-status-actions {
  align-items: center;
  display: flex;
  flex: 0 0 auto;

  :deep(.v-btn) {
    color: #fff;
  }
}

.ptpp-status-count {
  min-width: auto;
}

.ptpp-search-card {
  overflow: visible;
}

.ptpp-mcp-search-summary {
  margin: 8px 8px 0;
}

.ptpp-mcp-search-summary-content {
  align-items: center;
  display: flex;
  gap: 12px;
}

.ptpp-mcp-search-summary-text {
  flex: 1 1 auto;
  min-width: 0;
}

.ptpp-search-header {
  min-height: auto;
  padding: 7px 8px;
}

.ptpp-result-filter-row {
  align-items: flex-start;
  display: flex;
  gap: 16px;
  width: 100%;
}

.ptpp-result-filter {
  flex: 0 1 460px;
  margin-top: 1px;
  max-width: 460px;
  min-width: 260px;
}

.ptpp-result-filter:deep(.v-field) {
  border-radius: 0;
  font-size: 13px;
}

.ptpp-batch-toolbar {
  align-items: center;
  background: var(--ptpp-card-background);
  border-bottom: 1px solid var(--ptpp-divider);
  border-top: 1px solid var(--ptpp-divider);
  box-shadow: 0 3px 5px -3px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-wrap: nowrap;
  gap: 6px;
  height: 52px;
  min-height: 52px;
  overflow-x: auto;
  overflow-y: hidden;
  padding: 8px;
  position: sticky;
  top: 64px;
  z-index: 3;
}

.ptpp-batch-extra {
  border-radius: 2px;
  flex: 0 0 auto;
  height: 32px;
}

.ptpp-snapshot-button {
  color: #fff;
}

.ptpp-settings-button {
  color: #fff;
  width: 48px;
}

.ptpp-search-entity-table {
  width: 100%;
}

.ptpp-search-card :deep(#ptpp-search-entity-table .v-data-table__th),
.ptpp-search-card :deep(#ptpp-search-entity-table .v-data-table__td) {
  font-size: 12px;
  padding: 9px 8px !important;
}

.ptpp-search-card :deep(#ptpp-search-entity-table tbody .v-data-table__tr:nth-child(even) .v-data-table__td) {
  background: var(--ptpp-table-stripe);
}

.ptpp-search-card :deep(#ptpp-search-entity-table tbody .v-data-table__tr.ptpp-selected-row .v-data-table__td) {
  background: var(--ptpp-table-active) !important;
}

.ptpp-search-card :deep(#ptpp-search-entity-table .ptpp-responsive-action-column) {
  box-shadow: -1px 0 var(--ptpp-divider);
  white-space: nowrap;
}

.ptpp-search-card :deep(#ptpp-search-entity-table .v-data-table-footer__items-per-page .v-select),
.ptpp-search-card :deep(#ptpp-search-entity-table .v-data-table-footer__items-per-page .v-input) {
  min-width: 104px;
}

@media (max-width: 960px) {
  .ptpp-result-filter-row {
    flex-direction: column;
    gap: 6px;
  }

  .ptpp-result-filter {
    flex-basis: auto;
    max-width: none;
    min-width: 0;
    width: 100%;
  }
}
</style>
