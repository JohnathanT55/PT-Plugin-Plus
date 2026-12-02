<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import type { IKeepUploadTask, TKeepUploadTaskKey } from "@/shared/types.ts";
import { sendMessage } from "@/messages.ts";
import { formatSize, formatDate } from "@/options/utils.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { useMetadataStore } from "@/options/stores/metadata.ts";
import { useConfigStore } from "@/options/stores/config.ts";
import { clearMcpPageState, setMcpPageState } from "@/options/utils/aiContext.ts";
import { batchTorrentSizeBytes, shouldConfirmBatchSize } from "@/shared/downloadBatchPolicy.ts";
import { getReseedItemsSignature } from "@/shared/mcpBridge.ts";
import { getReseedTaskRevision, getReseedTaskRevisions } from "@/shared/reseedRevision.ts";

import NavButton from "@/options/components/NavButton.vue";
import SiteFavicon from "@/options/components/SiteFavicon/Index.vue";

const { t } = useI18n();
const runtimeStore = useRuntimeStore();
const metadataStore = useMetadataStore();
const configStore = useConfigStore();

const tasks = ref<IKeepUploadTask[]>([]);
const selectedTasks = ref<TKeepUploadTaskKey[]>([]);
const expanded = ref<string[]>([]);
const loading = ref(false);
const tablePage = ref(1);
const tableItemsPerPage = ref(10);
const tableSortBy = ref<any[]>([]);
const tableKey = ref(0); // 用于强制刷新表格
const editDialog = ref(false);
const editingTask = ref<IKeepUploadTask>();
const editDownloaderId = ref("");
const editSavePath = ref("");
const editLabel = ref("");
const editDownloader = computed(() => metadataStore.downloaders[editDownloaderId.value]);
const editSavePathItems = computed(() => editDownloader.value?.suggestFolders ?? []);
const editLabelItems = computed(() => editDownloader.value?.suggestTags ?? []);
let loadGeneration = 0;

const onStorageChanged: Parameters<typeof chrome.storage.local.onChanged.addListener>[0] = (changes) => {
  if (!Object.prototype.hasOwnProperty.call(changes, "keepUploadTask")) return;
  void loadTasks();
};

function publishMcpState() {
  setMcpPageState("reseed", {
    route: "KeepUploadTask",
    visible: true,
    selectionIds: selectedTasks.value.map(String),
    filters: loading.value ? { refreshing: true } : { refreshing: false },
    sortBy: tableSortBy.value,
    page: tablePage.value,
    itemsPerPage: tableItemsPerPage.value,
    columns: headers.flatMap((header) => (typeof header.key === "string" ? [header.key] : [])),
  });
}

function updateTableItemsPerPage(value: number) {
  tableItemsPerPage.value = value;
}

function updateTableSortBy(value: any[]) {
  tableSortBy.value = value;
}

const headers = [
  {
    title: t("KeepUploadTask.table.site"),
    key: "site",
    align: "center" as const,
    sortable: false,
    width: 52,
  },
  {
    title: t("KeepUploadTask.table.title"),
    key: "title",
    align: "start" as const,
  },
  { title: t("KeepUploadTask.table.size"), key: "size", align: "end" as const, width: 88 },
  { title: t("KeepUploadTask.table.count"), key: "count", align: "center" as const, width: 80 },
  { title: t("KeepUploadTask.table.time"), key: "time", align: "center" as const, width: 116 },
  { title: t("common.action"), key: "action", align: "center" as const, sortable: false, width: 196 },
];

async function loadTasks() {
  const generation = ++loadGeneration;
  loading.value = true;
  try {
    const nextTasks = await sendMessage("getKeepUploadTasks", undefined);
    // An older request may resolve after a newer storage event. Do not let it
    // overwrite the current page with stale rows or selections.
    if (generation !== loadGeneration) return;
    tasks.value = nextTasks;
    const validIds = new Set(nextTasks.map((task) => task.id));
    selectedTasks.value = selectedTasks.value.filter((id) => validIds.has(id));
    expanded.value = expanded.value.filter((id) => validIds.has(String(id)));
  } catch (e) {
    if (generation !== loadGeneration) return;
    // Preserve the last known-good rows on transient storage/MCP failures so
    // the UI does not falsely imply that all tasks disappeared.
    console.warn("Failed to refresh reseed tasks");
  } finally {
    if (generation === loadGeneration) loading.value = false;
  }
}

onMounted(() => {
  chrome.storage.local.onChanged.addListener(onStorageChanged);
  loadTasks();
  publishMcpState();
});
watch(
  [selectedTasks, loading, tablePage, tableItemsPerPage, tableSortBy],
  publishMcpState,
  { deep: true },
);
onBeforeUnmount(() => {
  chrome.storage.local.onChanged.removeListener(onStorageChanged);
  loadGeneration += 1;
  clearMcpPageState("reseed");
});

async function deleteTask(task: IKeepUploadTask) {
  if (!confirm(t("KeepUploadTask.deleteConfirm"))) return;

  try {
    const result = await sendMessage("executePtpCommand", {
      command: "reseed.delete",
      input: { taskId: task.id, expectedTaskRevision: await getReseedTaskRevision(task) },
      source: "ui",
    }) as { status?: string; failedCount?: number } | undefined;
    if (result?.status && result.status !== "executed" && result.status !== "partial_failure") throw new Error("reseed delete failed");
    await loadTasks();
    if (tasks.value.some((current) => current.id === task.id)) {
      selectedTasks.value = [...new Set([...selectedTasks.value, task.id])];
      runtimeStore.showSnakebar(t("KeepUploadTask.deleteError"), { color: "warning" });
      return;
    }
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteSuccess"), { color: "success" });
  } catch (e) {
    await loadTasks();
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteError"), { color: "error" });
  }
}

async function deleteSelectedTasks() {
  if (selectedTasks.value.length === 0) return;
  if (!confirm(t("KeepUploadTask.deleteSelectedConfirm", { count: selectedTasks.value.length }))) return;

  try {
    const ids = [...new Set(selectedTasks.value)];
    const selected = tasks.value.filter((task) => ids.includes(task.id));
    if (selected.length !== ids.length) {
      await loadTasks();
      runtimeStore.showSnakebar(t("KeepUploadTask.deleteError"), { color: "warning" });
      return;
    }
    const revisions = await getReseedTaskRevisions(selected);
    let failedCount = 0;
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      const batchRevisions = revisions.filter((item) => batch.includes(item.taskId));
      const result = await sendMessage("executePtpCommand", {
        command: "reseed.delete",
        input: { taskIds: batch, expectedRevisions: batchRevisions },
        source: "ui",
      }) as { status?: string; successCount?: number; failedCount?: number } | undefined;
      if (result?.status !== "executed" && result?.status !== "partial_failure") throw new Error("reseed delete failed");
      failedCount += Number(result.failedCount ?? 0);
    }
    await loadTasks();
    const remaining = ids.filter((id) => tasks.value.some((task) => task.id === id));
    if (failedCount > 0 || remaining.length > 0) {
      // Reconciliation retains only failed rows, so the user can retry them.
      selectedTasks.value = remaining;
      runtimeStore.showSnakebar(t("KeepUploadTask.deleteError"), { color: "warning" });
      return;
    }
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteSuccess"), { color: "success" });
  } catch (e) {
    await loadTasks();
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteError"), { color: "error" });
  }
}

async function clearAllTasks() {
  if (!confirm(t("KeepUploadTask.clearConfirm"))) return;

  try {
    const result = await sendMessage("executePtpCommand", {
      command: "reseed.clear",
      input: { expectedRevisions: await getReseedTaskRevisions(tasks.value) },
      source: "ui",
    }) as { status?: string } | undefined;
    if (result?.status !== "executed") throw new Error("reseed clear failed");
    await loadTasks();
    runtimeStore.showSnakebar(t("KeepUploadTask.clearSuccess"), { color: "success" });
  } catch (e) {
    await loadTasks();
    runtimeStore.showSnakebar(t("KeepUploadTask.clearError"), { color: "error" });
  }
}

async function sendReseed(task: IKeepUploadTask, mode: "base" | "others" | "all") {
  const itemCount = mode === "base" ? Math.min(1, task.items.length) : mode === "others" ? Math.max(0, task.items.length - 1) : task.items.length;
  if (!itemCount) return;
  if (mode !== "base" && !confirm(t("KeepUploadTask.sendConfirm", { count: itemCount }))) return;
  const selectedItems = mode === "base" ? task.items.slice(0, 1) : mode === "others" ? task.items.slice(1) : task.items.slice();
  if (
    shouldConfirmBatchSize(
      selectedItems,
      configStore.download.needConfirmWhenExceedSize,
      configStore.download.exceedSize,
      configStore.download.exceedSizeUnit,
    )
  ) {
    const totalSize = formatSize(batchTorrentSizeBytes(selectedItems));
    if (!confirm(`所选种子总体积约为 ${totalSize}，已超过 ${configStore.download.exceedSize} ${configStore.download.exceedSizeUnit}。是否继续推送？`)) return;
  }

  try {
    const result = await sendMessage("executePtpCommand", {
      command: "reseed.send",
      input: {
        taskId: task.id,
        mode,
        expectedItemsSignature: getReseedItemsSignature(task.items),
        expectedTaskRevision: await getReseedTaskRevision(task),
      },
      source: "ui",
    }) as { status?: string; totalCount?: number; failedCount?: number };
    if (result?.status !== "executed" && result?.status !== "queued") {
      throw new Error(result?.status || "send failed");
    }
    if (result.failedCount) {
      runtimeStore.showSnakebar(t("KeepUploadTask.sendSingleErrorWithReason", { reason: `${result.failedCount}/${result.totalCount ?? itemCount}` }), { color: "warning" });
      return;
    }
    runtimeStore.showSnakebar(t("KeepUploadTask.sendSingleSuccess"), { color: "success" });
  } catch (e) {
    const rawReason = e instanceof Error ? e.message : String(e);
    const reason = rawReason.trim() === "Fails." ? t("KeepUploadTask.qBittorrentLegacyFails") : rawReason;
    runtimeStore.showSnakebar(t("KeepUploadTask.sendSingleErrorWithReason", { reason }), { color: "error" });
  }
}

function openSavePathEditor(task: IKeepUploadTask) {
  editingTask.value = task;
  editDownloaderId.value = task.downloadOptions.downloaderId;
  editSavePath.value = task.downloadOptions.savePath || "";
  editLabel.value = task.downloadOptions.addTorrentOptions?.label || "";
  editDialog.value = true;
}

function closeSavePathEditor() {
  editDialog.value = false;
  editingTask.value = undefined;
}

async function saveTaskDownloadOptions() {
  const task = editingTask.value;
  const downloader = metadataStore.downloaders[editDownloaderId.value];
  if (!task || !downloader) return;

  try {
    const result = await sendMessage("executePtpCommand", {
      command: "reseed.update",
      input: {
        taskId: task.id,
        expectedTaskRevision: await getReseedTaskRevision(task),
        downloaderId: editDownloaderId.value,
        savePath: editSavePath.value,
        label: editLabel.value,
        autoStart: downloader.feature?.DefaultAutoStart ?? true,
      },
      source: "ui",
    }) as { status?: string };
    if (result?.status !== "executed") throw new Error(result?.status || "update failed");
    await loadTasks();
    tableKey.value++;
    runtimeStore.showSnakebar(t("KeepUploadTask.updateSuccess"), { color: "success" });
    closeSavePathEditor();
  } catch {
    runtimeStore.showSnakebar(t("KeepUploadTask.updateError"), { color: "error" });
  }
}
// 设为基准种子（移动到第一位并更新存储）
async function setAsBaseTorrent(task: IKeepUploadTask, itemIndex: number) {
  if (itemIndex === 0) {
    return;
  }

  // 更新任务存储
  try {
    const result = await sendMessage("executePtpCommand", {
      command: "reseed.set_base",
      input: {
        taskId: task.id,
        itemIndex,
        expectedItemsSignature: getReseedItemsSignature(task.items),
        expectedTaskRevision: await getReseedTaskRevision(task),
      },
      source: "ui",
    }) as { status?: string };
    if (result?.status !== "executed") throw new Error(result?.status || "set base failed");
    await loadTasks();
    // 强制刷新表格
    tableKey.value++;
    runtimeStore.showSnakebar(t("KeepUploadTask.setBaseSuccess"), { color: "success" });
  } catch {
    await loadTasks();
    runtimeStore.showSnakebar(t("KeepUploadTask.setBaseError"), { color: "error" });
  }
}

// 发送基准种子到下载器
function sendBaseTorrent(task: IKeepUploadTask) {
  void sendReseed(task, "base");
}

// 发送其他种子到下载器
function sendOtherTorrents(task: IKeepUploadTask) {
  void sendReseed(task, "others");
}

// 发送所有种子到下载器
function sendAllTorrents(task: IKeepUploadTask) {
  void sendReseed(task, "all");
}

// 复制下载链接
async function copyLinksToClipboard(task: IKeepUploadTask) {
  try {
    const result = await sendMessage("executePtpCommand", {
      command: "reseed.copy_links",
      input: { taskId: task.id, expectedItemsSignature: getReseedItemsSignature(task.items) },
      source: "ui",
    }) as { status?: string; copiedCount?: number };
    if (result?.status !== "executed") throw new Error(result?.status || "clipboard copy failed");
    runtimeStore.showSnakebar(t("KeepUploadTask.copySuccess", { count: result.copiedCount ?? task.items.length }), { color: "success" });
  } catch (e) {
    runtimeStore.showSnakebar(t("KeepUploadTask.copyError"), { color: "error" });
  }
}
</script>

<template>
  <v-alert :title="t('KeepUploadTask.title')" type="info" />

  <v-card>
    <v-card-title class="ptpp-page-toolbar">
      <NavButton
        color="error"
        :disabled="selectedTasks.length === 0"
        icon="mdi-delete"
        :text="t('common.remove')"
        @click="deleteSelectedTasks"
      />

      <NavButton
        color="error"
        :disabled="tasks.length === 0"
        icon="mdi-delete-sweep"
        :text="t('KeepUploadTask.clearAll')"
        @click="clearAllTasks"
      />

      <NavButton
        color="info"
        icon="mdi-help-circle"
        :text="t('common.howToUse')"
        href="https://github.com/pt-plugins/PT-Plugin-Plus/wiki/keep-upload-task"
        target="_blank"
        rel="noopener noreferrer nofollow"
      />
    </v-card-title>

    <v-data-table
      :key="tableKey"
      v-model="selectedTasks"
      v-model:expanded="expanded"
      :headers="headers"
      :items="tasks"
      :items-per-page="tableItemsPerPage"
      :sort-by="tableSortBy"
      :loading="loading"
      item-value="id"
      show-select
      show-expand
      class="keep-upload-table table-header-no-wrap elevation-1"
      v-model:page="tablePage"
      @update:itemsPerPage="updateTableItemsPerPage"
      @update:sortBy="updateTableSortBy"
    >
      <template #item.site="{ item }">
        <div class="d-flex flex-column align-center">
          <SiteFavicon :site-id="item.items[0]?.site" :size="18" />
        </div>
      </template>

      <template #item.title="{ item }">
        <div class="keep-upload-title-cell">
          <a
            :href="item.items[0]?.link"
            target="_blank"
            class="keep-upload-title-link text-decoration-none text-high-emphasis text-subtitle-1 text-truncate"
            rel="noopener noreferrer nofollow"
          >
            {{ item.title }}
          </a>
          <div class="keep-upload-save-path text-caption text-grey">
            <span class="keep-upload-save-path-text text-truncate">
              {{ t("KeepUploadTask.savePath") }}{{ item.downloadOptions?.clientName }} ->
              {{ item.downloadOptions?.savePath || t("KeepUploadTask.defaultPath") }}
            </span>
            <v-btn
              icon="mdi-pencil"
              size="x-small"
              variant="text"
              :title="t('KeepUploadTask.editSavePath')"
              @click.stop="openSavePathEditor(item)"
            />
          </div>
          <div class="keep-upload-torrent-count text-caption">
            {{ t("KeepUploadTask.torrentCount") }}{{ item.items.length }}
          </div>
        </div>
      </template>

      <template #item.size="{ item }">
        {{ formatSize(item.size) }}
      </template>

      <template #item.count="{ item }">
        {{ item.items.length }}
      </template>

      <template #item.time="{ item }">
        {{ formatDate(item.time) }}
      </template>

      <template #item.action="{ item }">
        <div class="keep-upload-actions">
          <v-btn
            icon
            variant="text"
            color="primary"
            :title="t('KeepUploadTask.sendBaseTorrent')"
            @click="sendBaseTorrent(item)"
          >
            <v-icon>mdi-numeric-1-circle</v-icon>
          </v-btn>
          <v-btn
            icon
            variant="text"
            color="info"
            :title="t('KeepUploadTask.sendOtherTorrents')"
            @click="sendOtherTorrents(item)"
          >
            <v-icon>mdi-numeric-2-circle</v-icon>
          </v-btn>
          <v-btn
            icon
            variant="text"
            color="success"
            :title="t('KeepUploadTask.sendAllTorrents')"
            @click="sendAllTorrents(item)"
          >
            <v-icon>mdi-download</v-icon>
          </v-btn>
          <v-btn
            icon
            variant="text"
            color="info"
            :title="t('KeepUploadTask.copyLinks')"
            @click="copyLinksToClipboard(item)"
          >
            <v-icon>mdi-content-copy</v-icon>
          </v-btn>
          <v-btn icon variant="text" color="error" :title="t('common.remove')" @click="deleteTask(item)">
            <v-icon>mdi-delete</v-icon>
          </v-btn>
        </div>
      </template>

      <template #item.data-table-expand="{ internalItem, isExpanded, toggleExpand }">
        <v-btn
          :icon="isExpanded(internalItem) ? 'mdi-chevron-up' : 'mdi-chevron-down'"
          size="small"
          :title="isExpanded(internalItem) ? t('KeepUploadTask.collapseDetails') : t('KeepUploadTask.expandDetails')"
          variant="text"
          @click="toggleExpand(internalItem)"
        />
      </template>

      <template #expanded-row="{ item }">
        <tr>
          <td :colspan="headers.length + 1" class="pa-0">
            <v-list density="compact" class="ml-10">
              <v-list-item v-for="(subItem, index) in item.items" :key="index" class="keep-upload-expanded-item">
                <template #prepend>
                  <div class="keep-upload-expanded-site">
                    <SiteFavicon :site-id="subItem.site" :size="16" />
                  </div>
                </template>
                <v-list-item-title>
                  <a :href="subItem.link" target="_blank" rel="noopener noreferrer nofollow">
                    {{ subItem.title }}
                  </a>
                </v-list-item-title>
                <v-list-item-subtitle>
                  {{ formatSize(subItem.size) }}, {{ t("KeepUploadTask.seeders") }}{{ subItem.seeders ?? "-" }},
                  {{ t("KeepUploadTask.leechers") }}{{ subItem.leechers ?? "-" }}
                </v-list-item-subtitle>
                <template #append>
                  <v-chip v-if="index === 0" color="primary" size="x-small" variant="tonal">
                    <v-icon start icon="mdi-star" />
                    {{ t("KeepUploadTask.baseTorrent") }}
                  </v-chip>
                  <v-btn
                    v-else
                    icon
                    variant="text"
                    color="primary"
                    size="small"
                    :title="t('KeepUploadTask.setAsBaseTorrent')"
                    @click="setAsBaseTorrent(item, Number(index))"
                  >
                    <v-icon>mdi-arrow-up-bold</v-icon>
                  </v-btn>
                </template>
              </v-list-item>
            </v-list>
          </td>
        </tr>
      </template>

      <template #no-data>
        <v-alert type="info" variant="tonal">
          {{ t("KeepUploadTask.emptyNotice") }}
        </v-alert>
      </template>
    </v-data-table>
  </v-card>

  <v-dialog v-model="editDialog" :aria-label="t('KeepUploadTask.editSavePath')" max-width="620">
    <v-card>
      <v-toolbar color="blue-grey-darken-2">
        <v-toolbar-title>{{ t("KeepUploadTask.editSavePath") }}</v-toolbar-title>
      </v-toolbar>
      <v-card-text class="d-grid ga-3 pt-5">
        <v-select
          v-model="editDownloaderId"
          :items="metadataStore.getSortedEnabledDownloaders"
          item-title="name"
          item-value="id"
          :label="t('DownloadHistory.table.downloader')"
        />
        <v-combobox v-model="editSavePath" :items="editSavePathItems" :label="t('KeepUploadTask.savePath')" />
        <v-combobox v-model="editLabel" :items="editLabelItems" :label="t('SentToDownloaderDialog.label')" />
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="closeSavePathEditor">
          {{ t("common.dialog.cancel") }}
        </v-btn>
        <v-btn color="primary" :disabled="!editDownloader" variant="elevated" @click="saveTaskDownloadOptions">
          {{ t("common.save") }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
  <v-alert type="warning" class="mt-4">
    <div>
      {{ t("KeepUploadTask.warning.title") }}
      <ul>
        <li>{{ t("KeepUploadTask.warning.item1") }}</li>
        <li>{{ t("KeepUploadTask.warning.item2") }}</li>
        <li>{{ t("KeepUploadTask.warning.item3") }}</li>
      </ul>
    </div>
  </v-alert>
</template>

<style scoped lang="scss">
.keep-upload-actions {
  display: inline-flex;
  flex-wrap: nowrap;
  justify-content: center;
  min-width: 180px;
  white-space: nowrap;

  :deep(.v-btn) {
    flex: 0 0 36px;
    height: 36px;
    width: 36px;
  }
}

.keep-upload-save-path {
  align-items: center;
  display: flex;
  gap: 2px;
  min-width: 0;
}

.keep-upload-save-path-text,
.keep-upload-title-cell,
.keep-upload-title-link {
  min-width: 0;
  overflow: hidden;
}

.keep-upload-title-cell,
.keep-upload-title-link {
  display: block;
  max-width: 100%;
}

.keep-upload-table :deep(.v-table__wrapper > table) {
  table-layout: fixed;
  width: 100%;
}

.keep-upload-table :deep(td) {
  overflow: hidden;
}

.keep-upload-expanded-site {
  align-items: center;
  display: flex;
  margin-inline-end: 12px;
}

@media (max-width: 1350px) {
  .keep-upload-save-path,
  .keep-upload-torrent-count {
    display: none;
  }
}
</style>
