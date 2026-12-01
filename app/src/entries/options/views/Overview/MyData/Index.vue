<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { watchDebounced } from "@vueuse/core";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { isUndefined } from "es-toolkit/compat";
import type { DataTableHeader } from "vuetify";
import { EResultParseStatus, getNextLevelUnMet, type ISiteUserConfig, type IUserInfo, type TSiteID } from "@ptd/site";

import { useConfigStore } from "@/options/stores/config.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { useMetadataStore } from "@/options/stores/metadata.ts";
import { useTableCustomFilter } from "@/options/directives/useAdvanceFilter.ts";
import { formatDate, formatSize, formatTimeAgo } from "@/options/utils.ts";
import { sendMessage } from "@/messages.ts";
import type { IAiSiteSummaryContext } from "@/shared/aiAssistant.ts";
import { normalizeJoinTime, projectRegistrationProgress } from "@/shared/mcpRedaction.ts";
import { createAiPageContextSession } from "@/options/utils/aiContext.ts";

import SiteName from "@/options/components/SiteName.vue";
import SiteFavicon from "@/options/components/SiteFavicon/Index.vue";
import ResultParseStatus from "@/options/components/ResultParseStatus.vue";
import NavButton from "@/options/components/NavButton.vue";
import UserLevelRequirementsTd from "./UserLevelRequirementsTd.vue";
import BonusFormatSpan from "./BonusFormatSpan.vue";
import SiteSignInDialog from "./SiteSignInDialog.vue";
import HistoryDataViewDialog from "./HistoryDataViewDialog.vue";

import { formatRatio } from "./utils/format.ts";
import { tableData, initTableData, flushSiteLastUserInfo } from "./utils/lastUserData.ts";
import { resolveOpenSiteIds, resolveRefreshSiteIds } from "./utils/siteActions.ts";
import { useMcpRefreshProgress } from "./utils/useMcpRefreshProgress.ts";

const { t, locale } = useI18n();
const router = useRouter();
const configStore = useConfigStore();
const runtimeStore = useRuntimeStore();
const metadataStore = useMetadataStore();
const tableSelected = ref<TSiteID[]>([]);
const tablePage = ref(1);
const historySiteId = ref<TSiteID | null>(null);
const showHistory = ref(false);
const aiContextSession = createAiPageContextSession("MyData");
const mcpRefreshStatus = useMcpRefreshProgress();

type TExtendDataTableHeader = DataTableHeader & { props?: any };

const fullTableHeader = reactive([
  {
    title: t("common.site"),
    key: "siteUserConfig.sortIndex",
    align: "center",
    props: { disabled: true },
  },
  { title: t("common.username"), key: "name", align: "center" },
  { title: t("MyData.table.levelName"), key: "levelName", align: "start", width: "15%" },
  // NOTE: 这里将key设为 uploaded, trueUploaded 而不是虚拟的 userData，可以让 v-data-table 使用 uploaded 的进行排序
  { title: t("MyData.table.userData"), key: "uploaded", align: "end" },
  { title: t("MyData.table.trueUserData"), key: "trueUploaded", align: "end" }, // 默认不显示
  { title: t("levelRequirement.ratio"), key: "ratio", align: "end" },
  { title: t("levelRequirement.trueRatio"), key: "trueRatio", align: "end" }, // 默认不显示
  { title: t("levelRequirement.uploads"), key: "uploads", align: "end" },
  { title: t("levelRequirement.seeding"), key: "seeding", align: "end" },
  { title: t("levelRequirement.seedingSize"), key: "seedingSize", align: "end" },
  { title: t("levelRequirement.bonus"), key: "bonus", align: "end" },
  { title: t("levelRequirement.bonusPerHour"), key: "bonusPerHour", align: "end" },
  { title: t("MyData.table.invites"), key: "invites", align: "end" }, // 默认不显示
  { title: t("MyData.table.joinTime"), key: "joinTime", align: "center" },
  { title: t("MyData.table.lastAccessAt"), key: "lastAccessAt", align: "center" }, // 默认不显示
  { title: t("MyData.table.updateAt"), key: "updateAt", align: "center" },
  { title: t("MyData.table.status"), key: "status", align: "center", sortable: false, props: { disabled: true } },
] as TExtendDataTableHeader[]);

const tableHeader = computed(() => {
  return fullTableHeader.filter(
    (item: TExtendDataTableHeader) =>
      item?.props?.disabled || configStore.tableBehavior.MyData.columns!.includes(item.key!),
  ) as DataTableHeader[];
});

const tableNonBooleanControlKey = [
  "joinTimeFormat",
  // Deprecated
  "joinTimeWeekOnly",
];

// 过滤出表格控制中非布尔类型的键
const filteredTableBooleanControlKeys = computed(() => {
  return Object.keys(configStore.myDataTableControl).filter(
    (key) => tableNonBooleanControlKey.indexOf(key) === -1,
  ) as (keyof typeof configStore.myDataTableControl)[];
});

interface IUserInfoItem extends IUserInfo {
  siteUserConfig: ISiteUserConfig;
  siteName: string;
}

const { tableWaitFilterRef, tableFilterRef, tableFilterFn, buildFilterDictFn } = useTableCustomFilter<IUserInfoItem>({
  parseOptions: {
    keywords: ["site", "status", "siteUserConfig.groups"],
    ranges: ["updateAt", "messageCount"],
  },
  titleFields: ["site", "siteName", "name"],
  format: {
    status: "number",
  },
});

const aiSiteSummaries = ref<IAiSiteSummaryContext[]>([]);
let aiSummaryGeneration = 0;
let aiContextAlive = true;

async function refreshAiSiteSummaries() {
  const generation = ++aiSummaryGeneration;
  const selectedItems = tableData.value.filter((item) => tableSelected.value.includes(item.site));
  const summaries = await Promise.all(
    selectedItems.map(async (item): Promise<IAiSiteSummaryContext> => {
      const requirements = await metadataStore.getSiteMergedMetadata(item.site, "levelRequirements", []);
      const joinTimestamp = normalizeJoinTime(item.joinTime);
      const unmet = requirements?.length ? getNextLevelUnMet({ ...item, joinTime: joinTimestamp }, requirements) : {};
      const nextLevel: Record<string, string | number> = {};
      for (const [key, value] of Object.entries(unmet ?? {})) {
        if (key === "level" || (typeof value !== "number" && typeof value !== "string")) continue;
        if (typeof value === "number" && !Number.isFinite(value)) continue;
        nextLevel[key] = value;
      }
      if (unmet?.level?.name) nextLevel.levelName = unmet.level.name;
      const registration = projectRegistrationProgress(unmet?.level?.interval, joinTimestamp, unmet?.interval);
      Object.assign(nextLevel, registration);
      if (registration.registrationStatus === "unavailable") delete nextLevel.interval;

      // Only site-level aggregates, registration metadata and locally computed
      // next-level gaps are sent. User identity, URL, cookies and raw site data
      // stay local.
      return {
        site: item.site,
        level: item.levelName,
        ...(joinTimestamp
          ? { joinedAt: new Date(joinTimestamp).toISOString(), joinedAtStatus: "available" as const }
          : { joinedAtStatus: "unavailable" as const }),
        ratio: item.ratio,
        uploaded: item.uploaded,
        downloaded: item.downloaded,
        seeding: item.seeding,
        seedingSize: item.seedingSize,
        bonus: typeof item.bonus === "number" ? item.bonus : undefined,
        hnr:
          typeof item.hnrUnsatisfied === "number" || typeof item.hnrPreWarning === "number"
            ? (item.hnrUnsatisfied ?? 0) + (item.hnrPreWarning ?? 0)
            : undefined,
        updatedAt: item.updateAt ? new Date(item.updateAt).toISOString() : undefined,
        ...(Object.keys(nextLevel).length ? { nextLevel } : {}),
      };
    }),
  );
  if (aiContextAlive && generation === aiSummaryGeneration) {
    aiSiteSummaries.value = summaries;
    // Use public site identifiers, never the account's display name.
    const sites =
      selectedItems
        .slice(0, 6)
        .map((item) => item.site)
        .join(", ") + (selectedItems.length > 6 ? "…" : "");
    const summarySuggestion =
      selectedItems.length === 0
        ? t("aiAssistant.suggestions.siteSummary")
        : selectedItems.length === 1
          ? t("aiAssistant.suggestions.siteSelected", { sites })
          : t("aiAssistant.suggestions.siteSelectedMany", { count: selectedItems.length, sites });
    aiContextSession.set({
      context: {
        siteSummary: summaries,
        selection: {
          source: selectedItems.length ? "selected" : "none",
          siteIds: selectedItems.map((item) => item.site),
        },
      },
      suggestions: [summarySuggestion],
    });
  }
}

function publishMcpState() {
  aiContextSession.setState({
    route: "MyData",
    visible: true,
    selectionIds: tableSelected.value.map(String),
    filters: tableWaitFilterRef.value ? { query: tableWaitFilterRef.value } : undefined,
    sortBy: configStore.tableBehavior.MyData.sortBy,
    page: tablePage.value,
    itemsPerPage: configStore.tableBehavior.MyData.itemsPerPage,
    columns: configStore.tableBehavior.MyData.columns,
  });
}

watch(
  [tableSelected, tableData, locale],
  () => {
    void refreshAiSiteSummaries();
  },
  { deep: true, immediate: true },
);

watch(
  [
    tableSelected,
    tableWaitFilterRef,
    () => configStore.tableBehavior.MyData.sortBy,
    () => configStore.tableBehavior.MyData.itemsPerPage,
    () => configStore.tableBehavior.MyData.columns,
    tablePage,
  ],
  publishMcpState,
  { deep: true },
);

onBeforeUnmount(() => {
  aiContextAlive = false;
  ++aiSummaryGeneration;
  aiContextSession.clear();
});

async function initPtppTable() {
  const columns = configStore.tableBehavior.MyData.columns ?? [];
  // The imported PTD defaults used an action column and absolute dates. Treat
  // that exact marker as an old UI preference and switch it to the PTPP view.
  if (columns.includes("action")) {
    configStore.tableBehavior.MyData.columns = [...columns.filter((column) => column !== "action"), "bonusPerHour"];
    configStore.tableBehavior.MyData.itemsPerPage = -1;
    configStore.myDataTableControl.joinTimeFormat = "alive";
    configStore.myDataTableControl.updateAtFormatAsAlive = true;
    await configStore.$save();
  }
  await initTableData();
}

onMounted(() => {
  void initPtppTable();
  publishMcpState();
});

// MCP and scheduled refreshes update the same metadata as the UI queue.
watchDebounced(
  () => metadataStore.lastUserInfo,
  () => void initTableData(),
  { debounce: 300, deep: true },
);

async function multiFlush() {
  const flushSiteIds = resolveRefreshSiteIds(tableSelected.value, tableData.value);

  if (flushSiteIds.length > 0) {
    if (tableSelected.value.length === 0) {
      runtimeStore.showSnakebar(t("MyData.index.noSiteSelectedRefreshAll"), { color: "info" });
    }
    await flushSiteLastUserInfo(flushSiteIds);
  } else {
    runtimeStore.showSnakebar(t("MyData.index.noRefreshableSite"), { color: "warning" });
  }
}

async function multiOpen() {
  const openSiteIds = resolveOpenSiteIds(tableSelected.value, tableData.value);
  const result = (await sendMessage("executePtpCommand", {
    command: "sites.open",
    input: { siteIds: openSiteIds },
    source: "ui",
  })) as { openedCount?: number };
  if ((result?.openedCount ?? 0) === 0) {
    runtimeStore.showSnakebar(t("MyData.index.noOpenableSite"), { color: "warning" });
  }
}

function viewTimeline() {
  router.push({ name: "UserDataTimeline" });
}

function viewStatistic() {
  router.push({ name: "UserDataStatistic" });
}

function viewHistory(siteId: TSiteID) {
  historySiteId.value = siteId;
  showHistory.value = true;
}
</script>

<template>
  <v-alert class="ptpp-section-title" :title="t('route.Overview.MyData')" type="info" />
  <v-card class="ptpp-my-data-card">
    <v-card-title class="ptpp-my-data-toolbar">
      <v-row align="center" class="ma-0 ga-2">
        <!-- 老版 PTPP 交互：刷新期间按钮保持绿色，仅显示加载状态并防止重复提交。 -->
        <NavButton
          :text="t('MyData.index.flushSelectSite')"
          color="green"
          icon="mdi-cached"
          :loading="runtimeStore.isUserInfoFlush"
          :disabled="runtimeStore.isUserInfoFlush"
          @click="multiFlush"
        />

        <NavButton
          color="indigo"
          icon="mdi-open-in-new"
          :text="t('MyData.index.multiOpen')"
          :title="t('MyData.index.multiOpenHint')"
          @click="multiOpen"
        />

        <SiteSignInDialog />

        <v-btn
          class="ptpp-chart-button ptpp-toolbar-button--fixed"
          color="green"
          :title="t('MyData.index.viewTimeline')"
          @click="viewTimeline"
        >
          <v-icon icon="mdi-chart-timeline-variant" />
        </v-btn>
        <v-btn
          class="ptpp-chart-button ptpp-toolbar-button--fixed"
          color="green"
          :title="t('MyData.index.viewStatistic')"
          @click="viewStatistic"
        >
          <v-icon icon="mdi-equalizer" />
        </v-btn>
        <v-menu :close-on-content-clicks="false">
          <template v-slot:activator="{ props }">
            <NavButton color="blue" icon="mdi-cog" :text="t('MyData.index.setting')" class="mr-1" v-bind="props" />
          </template>
          <v-list>
            <!-- 入站时间显示 -->
            <v-list-item>
              <template v-slot:prepend>
                <v-list-item-action start class="ml-2">
                  <v-icon icon="mdi-calendar-account" class="mr-2" />
                  <span class="text-subtitle-2">{{ t("MyData.index.joinTimeFormat") }}</span>
                </v-list-item-action>
              </template>

              <v-btn-toggle
                v-model="configStore.myDataTableControl.joinTimeFormat"
                density="compact"
                hide-details
                class="ml-2"
                @click.stop
                @update:model-value="() => configStore.$save()"
              >
                <v-btn
                  v-for="type in ['alive', 'aliveWeek', 'added']"
                  :key="type"
                  :value="type"
                  :title="t(`MyData.index.joinTimeFormatOptions.${type}`)"
                  density="compact"
                  hide-details
                >
                  {{ t(`MyData.index.joinTimeFormatOptions.${type}`) }}
                </v-btn>
              </v-btn-toggle>
            </v-list-item>

            <v-divider />

            <!-- 其他开关控制 -->
            <v-list-item v-for="index in filteredTableBooleanControlKeys" :key="index" :value="index">
              <template v-slot:prepend>
                <v-list-item-action start class="ml-2">
                  <v-switch
                    v-model="configStore.myDataTableControl[index]"
                    :label="`&nbsp;${t('MyData.index.' + index)}`"
                    color="success"
                    density="compact"
                    hide-details
                    @click.stop
                    @update:model-value="() => configStore.$save()"
                  />
                </v-list-item-action>
              </template>
            </v-list-item>
          </v-list>
        </v-menu>

        <v-combobox
          v-model="configStore.tableBehavior.MyData.columns"
          :items="fullTableHeader"
          :return-object="false"
          chips
          class="table-header-filter-clear"
          density="compact"
          hide-details
          item-value="key"
          :label="t('MyData.index.selectColumns')"
          max-width="180"
          multiple
          prepend-inner-icon="mdi-filter-cog"
          @update:model-value="(v) => configStore.updateTableBehavior('MyData', 'columns', v)"
        >
          <template #chip="{ item, index }">
            <v-chip v-if="index === 0">
              <span>{{ item.title }}</span>
            </v-chip>
            <span v-if="index === 1" class="text-grey caption">
              (+{{ configStore.tableBehavior.MyData.columns!.length - 1 }})
            </span>
          </template>
        </v-combobox>

        <v-spacer />

        <v-text-field
          v-model="tableWaitFilterRef"
          append-icon="mdi-magnify"
          clearable
          density="compact"
          hide-details
          label="Search"
          class="ptpp-my-data-search"
          single-line
          @click:clear="buildFilterDictFn('')"
        />
      </v-row>
    </v-card-title>
    <v-data-table
      v-model="tableSelected"
      :custom-filter="tableFilterFn"
      :filter-keys="['site'] /* 对每个item值只检索一次 */"
      :headers="tableHeader"
      :items="tableData"
      :items-per-page="configStore.tableBehavior.MyData.itemsPerPage"
      :multi-sort="configStore.enableTableMultiSort"
      :search="tableFilterRef"
      :sort-by="configStore.tableBehavior.MyData.sortBy"
      v-model:page="tablePage"
      class="ptpp-my-data-table table-stripe table-header-no-wrap"
      hover
      item-selectable="selectable"
      item-value="site"
      show-select
      @update:itemsPerPage="(v: number) => configStore.updateTableBehavior('MyData', 'itemsPerPage', v)"
      @update:sortBy="(v: any[]) => configStore.updateTableBehavior('MyData', 'sortBy', v)"
    >
      <!-- 站点信息 -->
      <template #item.siteUserConfig.sortIndex="{ item }">
        <div class="d-flex flex-column align-center">
          <v-badge
            :model-value="configStore.myDataTableControl.showUnreadMessage && (item.messageCount ?? 0) > 0"
            :content="(item.messageCount ?? 0) > 10 ? undefined : item.messageCount"
            color="error"
          >
            <div class="favicon-hover-wrapper favicon-hover-bg">
              <SiteFavicon
                :site-id="item.site"
                :size="configStore.myDataTableControl.showSiteName ? 18 : 24"
                @click="() => flushSiteLastUserInfo([item.site])"
              />
            </div>
          </v-badge>

          <SiteName v-if="configStore.myDataTableControl.showSiteName" :site-id="item.site" />
        </div>
      </template>

      <!-- 用户名，用户ID -->
      <template #item.name="{ item }">
        <span :title="item.id as string" class="text-no-wrap">
          {{ configStore.myDataTableControl.showUserName ? (item.name ?? "-") : "******" }}
        </span>
      </template>

      <!-- 等级信息，升级信息 -->
      <template #item.levelName="{ item }">
        <UserLevelRequirementsTd :user-info="item" />
      </template>

      <!-- 上传、下载 -->
      <template #item.uploaded="{ item }">
        <v-container>
          <v-row class="flex-nowrap" justify="end">
            <span class="text-no-wrap">
              {{ typeof item.uploaded !== "undefined" ? formatSize(item.uploaded) : "-" }}
            </span>
            <v-icon color="green-darken-4" icon="mdi-chevron-up" size="small"></v-icon>
          </v-row>
          <v-row class="flex-nowrap" justify="end">
            <span class="text-no-wrap">
              {{ typeof item.downloaded !== "undefined" ? formatSize(item.downloaded) : "-" }}
            </span>
            <v-icon color="red-darken-4" icon="mdi-chevron-down" size="small"></v-icon>
          </v-row>
        </v-container>
      </template>

      <!-- 真实上传、下载 -->
      <template #item.trueUploaded="{ item }">
        <v-container>
          <v-row class="flex-nowrap" justify="end">
            <span class="text-no-wrap">
              {{ typeof item.trueUploaded !== "undefined" ? formatSize(item.trueUploaded) : "-" }}
            </span>
            <v-icon color="green-darken-4" icon="mdi-chevron-up" size="small"></v-icon>
          </v-row>
          <v-row class="flex-nowrap" justify="end">
            <span class="text-no-wrap">
              {{ typeof item.trueDownloaded !== "undefined" ? formatSize(item.trueDownloaded) : "-" }}
            </span>
            <v-icon color="red-darken-4" icon="mdi-chevron-down" size="small"></v-icon>
          </v-row>
        </v-container>
      </template>

      <!-- 分享率 -->
      <template #item.ratio="{ item }">
        <span class="text-no-wrap">{{ formatRatio(item) }}</span>
      </template>

      <!-- 真实分享率 -->
      <template #item.trueRatio="{ item }">
        <span class="text-no-wrap">{{ formatRatio(item, "trueRatio") }}</span>
      </template>

      <!-- 发布数 -->
      <template #item.uploads="{ item }">
        <span class="text-no-wrap">{{ item.uploads ?? "-" }}</span>
      </template>

      <!-- 做种数， H&R 情况  -->
      <template #item.seeding="{ item }">
        <v-container class="py-0">
          <v-row align="center" class="flex-nowrap my-0" justify="end">
            <span class="text-no-wrap">{{ item.seeding ?? "-" }}</span>
          </v-row>
          <v-row v-if="configStore.myDataTableControl.showHnR" align="center" class="flex-nowrap my-0" justify="end">
            <span
              v-if="typeof item.hnrPreWarning !== 'undefined' && item.hnrPreWarning > 0"
              class="d-inline-flex align-center ml-2"
            >
              <v-icon
                :title="t('levelRequirement.hnrPreWarning')"
                color="yellow-darken-4"
                icon="mdi-alert"
                size="small"
              />
              <span class="text-no-wrap">
                {{ item.hnrPreWarning }}
              </span>
            </span>
            <span
              v-if="typeof item.hnrUnsatisfied !== 'undefined' && item.hnrUnsatisfied > 0"
              class="d-inline-flex align-center ml-1"
            >
              <v-icon
                :title="t('levelRequirement.hnrUnsatisfied')"
                color="red-darken-4"
                icon="mdi-alert-circle"
                size="small"
              />
              <span class="text-no-wrap">
                {{ item.hnrUnsatisfied }}
              </span>
            </span>
          </v-row>
        </v-container>
      </template>

      <!-- 做种量 -->
      <template #item.seedingSize="{ item }">
        <span class="text-no-wrap">
          {{ typeof item.seedingSize !== "undefined" ? formatSize(item.seedingSize) : "-" }}
        </span>
      </template>

      <!-- 魔力/积分 -->
      <template #item.bonus="{ item }">
        <v-container>
          <v-row align="center" class="flex-nowrap" justify="end">
            <v-icon :title="t('levelRequirement.bonus')" color="green-darken-4" icon="mdi-currency-usd" size="small" />
            <BonusFormatSpan :num="item.bonus" />
          </v-row>
          <v-row
            v-if="
              configStore.myDataTableControl.showSeedingBonus &&
              item.seedingBonus !== '' &&
              !isUndefined(item.seedingBonus)
            "
            align="center"
            class="flex-nowrap"
            justify="end"
          >
            <v-icon
              :title="t('levelRequirement.seedingBonus')"
              color="green-darken-4"
              icon="mdi-lightning-bolt-circle"
              size="small"
            />
            <BonusFormatSpan :num="item.seedingBonus" />
          </v-row>
        </v-container>
      </template>

      <template #item.bonusPerHour="{ item }">
        <BonusFormatSpan :num="item.bonusPerHour" />
      </template>

      <template #item.invites="{ item }">
        <span class="text-no-wrap">{{ typeof item.invites !== "undefined" ? item.invites : "-" }}</span>
      </template>

      <!-- 入站时间 -->
      <template #item.joinTime="{ item }">
        <span class="text-no-wrap" :title="item.joinTime ? (formatDate(item.joinTime) as string) : '-'">
          {{
            typeof item.joinTime !== "undefined"
              ? configStore.myDataTableControl.joinTimeFormat === "aliveWeek"
                ? formatTimeAgo(item.joinTime, { weekOnly: true })
                : configStore.myDataTableControl.joinTimeFormat === "alive"
                  ? formatTimeAgo(item.joinTime)
                  : formatDate(item.joinTime, "yyyy-MM-dd")
              : "-"
          }}
        </span>
      </template>

      <!-- 最近访问时间 -->
      <template #item.lastAccessAt="{ item }">
        <span class="text-no-wrap" :title="item.lastAccessAt ? (formatDate(item.lastAccessAt) as string) : '-'">
          <template v-if="typeof item.lastAccessAt !== 'undefined'">
            {{ formatDate(item.lastAccessAt) }}
            <v-icon
              v-if="item.lastAccessDuration >= 5"
              icon="mdi-alert"
              :color="item.lastAccessDuration >= 15 ? 'red' : 'amber'"
              :title="t('MyData.table.lastAccessDurationNote', [item.lastAccessDuration])"
            />
          </template>
          <template v-else>-</template>
        </span>
      </template>

      <!-- 更新时间 -->
      <template #item.updateAt="{ item }">
        <div class="d-inline-flex align-center ga-1 text-no-wrap">
          <v-btn
            v-if="item.status === EResultParseStatus.success"
            :to="{ name: 'UserDataStatistic', query: { sites: [item.site] } }"
            size="small"
            variant="tonal"
            :title="item.updateAt ? (formatDate(item.updateAt) as string) : '-'"
          >
            {{
              item.updateAt
                ? configStore.myDataTableControl.updateAtFormatAsAlive
                  ? formatTimeAgo(item.updateAt)
                  : formatDate(item.updateAt)
                : "-"
            }}
          </v-btn>
          <v-btn
            icon="mdi-history"
            size="x-small"
            variant="text"
            :title="t('MyData.HistoryDataView.title')"
            :aria-label="t('MyData.HistoryDataView.title')"
            @click="viewHistory(item.site)"
          />
        </div>
      </template>

      <template #item.status="{ item }">
        <template v-if="runtimeStore.userInfo.flushPlan[item.site] || mcpRefreshStatus(item.site, item.updateAt) === 'running'">
          <v-progress-circular
            class="ptpp-site-refresh-progress"
            data-refresh-status="running"
            color="green"
            indeterminate
            :title="t('MyData.refreshProgress.running')"
            :aria-label="t('MyData.refreshProgress.running')"
            :width="3"
            size="30"
          />
        </template>
        <span
          v-else-if="mcpRefreshStatus(item.site, item.updateAt)"
          class="text-no-wrap"
          :class="{
            'text-error': mcpRefreshStatus(item.site, item.updateAt) === 'failed',
            'text-success': mcpRefreshStatus(item.site, item.updateAt) === 'success',
          }"
          :data-refresh-status="mcpRefreshStatus(item.site, item.updateAt)"
        >
          {{ t(`MyData.refreshProgress.${mcpRefreshStatus(item.site, item.updateAt)}`) }}
        </span>
        <ResultParseStatus v-else-if="item.status !== EResultParseStatus.success" :status="item.status" />
      </template>
    </v-data-table>
  </v-card>
  <HistoryDataViewDialog v-model="showHistory" :site-id="historySiteId" />
</template>

<style scoped lang="scss">
.ptpp-section-title {
  margin-bottom: 8px;
}

.ptpp-my-data-card {
  overflow: hidden;
}

.ptpp-my-data-toolbar {
  min-height: 110px;
  padding: 16px;
}

.ptpp-my-data-table {
  width: 100%;
}

.ptpp-my-data-table:deep(.v-data-table__th),
.ptpp-my-data-table:deep(.v-data-table__td) {
  padding-inline: 5px !important;
  font-size: 0.8125rem;
}

.ptpp-my-data-table:deep(tbody .v-data-table__tr) {
  height: 56px;
}

.favicon-hover-wrapper {
  cursor: pointer;
}

.ptpp-my-data-search {
  flex: 0 1 760px;
  max-width: 760px;
}

.ptpp-chart-button {
  border-radius: 2px;
  box-shadow: 0 2px 2px rgba(0, 0, 0, 0.2);
  min-width: 52px;
  padding-inline: 14px;
}

.ptpp-my-data-table:deep(.v-data-table-footer__items-per-page .v-select),
.ptpp-my-data-table:deep(.v-data-table-footer__items-per-page .v-input) {
  flex: 0 0 104px;
  min-width: 104px;
  width: 104px;
}

.ptpp-my-data-table:deep(.v-data-table-footer__items-per-page .v-field__input) {
  min-width: 42px;
  overflow: visible;
}

.favicon-hover-bg {
  border-radius: 50%;
  transition: background 0.2s;
  display: inline-flex;
  padding: 4px;
}

.favicon-hover-bg:hover {
  background: rgba(0, 0, 0, 0.3);
}
</style>
