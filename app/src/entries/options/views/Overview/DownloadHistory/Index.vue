<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { onBeforeUnmount, onMounted, onUnmounted, ref, shallowRef, computed, watch } from "vue";
import type { DataTableHeader } from "vuetify";

import { sendMessage } from "@/messages.ts";
import { resolveReseedTorrentId } from "@/shared/reseedTorrent.ts";
import { formatDate } from "@/options/utils.ts";
import { useConfigStore } from "@/options/stores/config.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import type { ITorrentDownloadMetadata, TTorrentDownloadKey } from "@/shared/types.ts";
import { clearMcpPageState, setMcpPageState } from "@/options/utils/aiContext.ts";

import SiteFavicon from "@/options/components/SiteFavicon/Index.vue";
import SiteName from "@/options/components/SiteName.vue";
import TorrentTitleTd from "@/options/components/TorrentTitleTd.vue";
import DeleteDialog from "@/options/components/DeleteDialog.vue";
import DownloaderLabel from "@/options/components/DownloaderLabel.vue";
import NavButton from "@/options/components/NavButton.vue";
import ReDownloadSelectDialog from "./ReDownloadSelectDialog.vue";
import AdvanceFilterGenerateDialog from "./AdvanceFilterGenerateDialog.vue";

import {
  downloadHistory,
  downloadHistoryList,
  downloadStatusMap,
  tableCustomFilter,
  clearWatchingMap,
  throttleLoadDownloadHistory,
} from "./utils.ts"; // <-- 主要方法

const { t } = useI18n();
const configStore = useConfigStore();
const runtimeStore = useRuntimeStore();

const { tableFilterRef, tableWaitFilterRef, tableFilterFn } = tableCustomFilter;

const tableHeader = computed(
  () =>
    [
      { title: t("common.site"), key: "siteId", align: "center", width: 76 },
      {
        title: t("DownloadHistory.table.title"),
        key: "title",
        align: "start",
      },
      { title: t("DownloadHistory.table.downloader"), key: "downloaderId", width: 136, align: "start" },
      { title: t("DownloadHistory.table.downloadAt"), key: "downloadAt", align: "center", width: 140 },
      { title: t("DownloadHistory.table.status"), key: "downloadStatus", width: 112 },
      { title: t("common.action"), key: "action", align: "center", sortable: false, width: 112 },
    ] as DataTableHeader[],
);
const tableSelected = ref<TTorrentDownloadKey[]>([]);
const tablePage = ref(1);

const showAdvanceFilterDialog = ref<boolean>(false);

const showReDownloadSelectDialog = ref<boolean>(false);
const reDownloadTorrentListRef = shallowRef<ITorrentDownloadMetadata[]>([]);

function reDownloadTorrent(downloadHistoryIds: TTorrentDownloadKey[]) {
  const reDownloadTorrentList = [];
  for (const downloadHistoryId of downloadHistoryIds) {
    const history: ITorrentDownloadMetadata = downloadHistory.value[downloadHistoryId];
    if (history) {
      reDownloadTorrentList.push(history);
    }
  }
  reDownloadTorrentListRef.value = reDownloadTorrentList;
  showReDownloadSelectDialog.value = true;
}

const showDeleteDialog = ref<boolean>(false);
const toDeleteIds = ref<TTorrentDownloadKey[]>([]);
const isClearingAll = ref(false);

function publishMcpState() {
  setMcpPageState("download-history", {
    route: "DownloadHistory",
    visible: true,
    selectionIds: tableSelected.value.map(String),
    filters: tableWaitFilterRef.value ? { query: tableWaitFilterRef.value } : undefined,
    sortBy: configStore.tableBehavior.DownloadHistory.sortBy,
    page: tablePage.value,
    itemsPerPage: configStore.tableBehavior.DownloadHistory.itemsPerPage,
    columns: tableHeader.value.flatMap((header) => (typeof header.key === "string" ? [header.key] : [])),
  });
}

async function deleteDownloadHistory(downloadHistoryIds: TTorrentDownloadKey[]) {
  toDeleteIds.value = downloadHistoryIds;
  showDeleteDialog.value = true;
}

async function confirmDeleteDownloadHistory(downloadHistoryId: TTorrentDownloadKey) {
  await sendMessage("executePtpCommand", {
    command: "download_history.delete",
    input: { downloadId: String(downloadHistoryId) },
    source: "ui",
  });
}

function handleDownloadHistoryDeleted() {
  const deletedIds = new Set(toDeleteIds.value);
  tableSelected.value = tableSelected.value.filter((id) => !deletedIds.has(id));
  toDeleteIds.value = [];
  throttleLoadDownloadHistory();
}

async function clearAllDownloadHistory() {
  const count = downloadHistoryList.value.length;
  if (!count || !confirm(t("DownloadHistory.clearConfirm", { count }))) return;

  isClearingAll.value = true;
  try {
    clearWatchingMap();
    await sendMessage("executePtpCommand", { command: "download_history.clear", input: {}, source: "ui" });
    downloadHistory.value = {};
    tableSelected.value = [];
    tableCustomFilter.buildAdvanceItemPropsFn();
    runtimeStore.showSnakebar(t("DownloadHistory.clearSuccess"), { color: "success" });
  } catch (error) {
    runtimeStore.showSnakebar(t("DownloadHistory.clearError"), { color: "error" });
    throttleLoadDownloadHistory();
  } finally {
    isClearingAll.value = false;
  }
}

const showDownloadDetailDialog = ref<boolean>(false);
const downloadDetail = ref<ITorrentDownloadMetadata | null>(null);

const downloadDetailHint = computed(() => {
  const history = downloadDetail.value;
  if (history?.downloadStatus === "duplicate") return t("DownloadHistory.duplicateDetail");
  if (history?.downloadStatus === "failed" && history.errorMessage === "Downloader rejected the torrent") {
    return t("DownloadHistory.unknownFailureDetail");
  }
  return "";
});

const safeDownloadDetail = computed(() => {
  const history = downloadDetail.value;
  if (!history) return {};

  return {
    siteId: history.siteId,
    torrentId: resolveReseedTorrentId(history.torrentId, history.url ?? history.torrent?.url) ?? history.torrentId,
    title: history.title || history.torrent?.title || "",
    downloaderId: history.downloaderId,
    downloadAt: formatDate(history.downloadAt ?? 0),
    downloadStatus: history.downloadStatus,
    savePath: history.addTorrentOptions?.savePath || "",
    label: history.addTorrentOptions?.label || "",
    addAtPaused: history.addTorrentOptions?.addAtPaused ?? false,
    errorMessage: history.errorMessage || "",
  };
});

function viewDownloadDetail(history: ITorrentDownloadMetadata) {
  downloadDetail.value = history;
  showDownloadDetailDialog.value = true;
}

onMounted(() => {
  throttleLoadDownloadHistory();
  publishMcpState();
});

onUnmounted(() => {
  clearWatchingMap();
});
onBeforeUnmount(() => clearMcpPageState("download-history"));
watch([tableSelected, tableWaitFilterRef, tablePage, () => configStore.tableBehavior.DownloadHistory.sortBy, () => configStore.tableBehavior.DownloadHistory.itemsPerPage], publishMcpState, { deep: true });
</script>

<template>
  <v-alert :title="t('route.Overview.DownloadHistory')" type="info" />
  <v-card>
    <v-card-title class="ptpp-page-toolbar">
      <v-row class="ma-0">
        <!-- 按钮组 -->
        <NavButton
          color="green"
          icon="mdi-cached"
          :text="t('DownloadHistory.refresh')"
          @click="() => throttleLoadDownloadHistory()"
        />

        <v-divider vertical class="mx-2" />

        <NavButton
          :disabled="tableSelected.length === 0"
          color="primary"
          icon="mdi-tray-arrow-down"
          :text="t('DownloadHistory.reDownload')"
          @click="() => reDownloadTorrent(tableSelected)"
        />

        <NavButton
          :disabled="tableSelected.length === 0"
          :text="t('common.remove')"
          color="error"
          icon="mdi-minus"
          @click="deleteDownloadHistory(tableSelected)"
        />

        <NavButton
          :disabled="downloadHistoryList.length === 0"
          :loading="isClearingAll"
          :text="t('DownloadHistory.clearAll')"
          color="error"
          icon="mdi-delete-sweep"
          @click="clearAllDownloadHistory"
        />

        <v-spacer />

        <!-- 筛选框 -->
        <v-text-field
          v-model="tableWaitFilterRef"
          append-icon="mdi-magnify"
          clearable
          density="compact"
          hide-details
          :label="t('DownloadHistory.filterPlaceholder')"
          max-width="500"
          prepend-inner-icon="mdi-filter"
          single-line
          @click:prepend-inner="showAdvanceFilterDialog = true"
        />
      </v-row>
    </v-card-title>
    <v-card-text>
      <v-data-table
        v-model="tableSelected"
        :custom-filter="tableFilterFn"
        :filter-keys="['id'] /* 对每个item值只检索一次 */"
        :headers="tableHeader"
        :items="downloadHistoryList"
        :items-per-page="configStore.tableBehavior.DownloadHistory.itemsPerPage"
        v-model:page="tablePage"
        :multi-sort="configStore.enableTableMultiSort"
        :search="tableFilterRef"
        :sort-by="configStore.tableBehavior.DownloadHistory.sortBy"
        class="download-history-table table-stripe table-header-no-wrap"
        hover
        item-value="id"
        show-select
        @update:itemsPerPage="(v: number) => configStore.updateTableBehavior('DownloadHistory', 'itemsPerPage', v)"
        @update:sortBy="(v: any[]) => configStore.updateTableBehavior('DownloadHistory', 'sortBy', v)"
      >
        <template #item.siteId="{ item }">
          <div class="d-flex flex-column align-center">
            <template v-if="item.siteId">
              <SiteFavicon :site-id="item.siteId" :size="18" />
              <SiteName :site-id="item.siteId" />
            </template>
            <span v-else aria-label="No tracker site">—</span>
          </div>
        </template>

        <template #item.title="{ item }">
          <div class="download-history-title-cell">
            <TorrentTitleTd v-if="item.torrent" :item="item.torrent" />
          </div>
        </template>

        <template #item.downloaderId="{ item }">
          <DownloaderLabel :downloader="item.downloaderId" />
        </template>

        <template #item.downloadAt="{ item }">
          <span class="t_downloadAt text-no-wrap">{{ formatDate(item.downloadAt ?? 0) }}</span>
        </template>

        <template #item.downloadStatus="{ item }">
          <v-chip
            :prepend-icon="downloadStatusMap[item.downloadStatus as keyof typeof downloadStatusMap].icon"
            :color="downloadStatusMap[item.downloadStatus as keyof typeof downloadStatusMap].color"
            @click="() => viewDownloadDetail(item)"
          >
            {{ downloadStatusMap[item.downloadStatus as keyof typeof downloadStatusMap].title }}
          </v-chip>
        </template>

        <template #item.action="{ item }">
          <v-btn-group class="table-action" density="compact" variant="plain">
            <v-btn
              :title="t('DownloadHistory.reDownload')"
              color="primary"
              icon="mdi-tray-arrow-down"
              size="small"
              @click="() => reDownloadTorrent([item.id!])"
            />

            <v-btn
              :title="t('common.remove')"
              color="error"
              icon="mdi-delete"
              size="small"
              @click="() => deleteDownloadHistory([item.id!])"
            />
          </v-btn-group>
        </template>
      </v-data-table>
    </v-card-text>
  </v-card>

  <ReDownloadSelectDialog
    v-model="showReDownloadSelectDialog"
    :torrent-items="reDownloadTorrentListRef"
    @re-download-complete="() => throttleLoadDownloadHistory()"
  />

  <AdvanceFilterGenerateDialog v-model="showAdvanceFilterDialog" />

  <DeleteDialog
    v-model="showDeleteDialog"
    :to-delete-ids="toDeleteIds"
    :confirm-delete="confirmDeleteDownloadHistory"
    @all-delete="handleDownloadHistoryDeleted"
  />

  <v-dialog v-model="showDownloadDetailDialog" :aria-label="t('DownloadHistory.details')" width="800">
    <v-card>
      <v-toolbar color="blue-grey-darken-2" density="compact">
        <v-toolbar-title>{{ t("DownloadHistory.details") }}</v-toolbar-title>
        <template #append>
          <v-btn icon="mdi-close" :title="t('common.dialog.close')" @click="showDownloadDetailDialog = false" />
        </template>
      </v-toolbar>
      <v-card-text>
        <v-alert v-if="downloadDetailHint" type="info" class="mb-3" :text="downloadDetailHint" />
        <!-- Never render the raw request object here. Torrent URLs and request
             headers may contain passkeys, cookies, or authorization tokens. -->
        <pre>{{ JSON.stringify(safeDownloadDetail, null, 2) }}</pre>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<style scoped lang="scss">
.download-history-table :deep(.v-table__wrapper > table) {
  table-layout: fixed;
  width: 100%;
}

.download-history-table :deep(td) {
  overflow: hidden;
}

.download-history-title-cell {
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}

.download-history-title-cell :deep(.t_main) {
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}

.table-action :deep(.v-btn) {
  min-width: 36px;
  width: 36px;
}
</style>
