<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { CAddTorrentOptions } from "@ptd/downloader";

import type { IDownloadTorrentOption, IKeepUploadTask, TKeepUploadTaskKey } from "@/shared/types.ts";
import { sendMessage } from "@/messages.ts";
import { formatSize, formatDate } from "@/options/utils.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { useMetadataStore } from "@/options/stores/metadata.ts";
import { clearMcpPageState, setMcpPageState } from "@/options/utils/aiContext.ts";

import { resolveSiteDownloadTarget } from "@/shared/downloadTarget.ts";
import NavButton from "@/options/components/NavButton.vue";
import SiteFavicon from "@/options/components/SiteFavicon/Index.vue";
import { dispatchDownloadOptions } from "@/options/components/SentToDownloaderDialog/utils.ts";

const { t } = useI18n();
const runtimeStore = useRuntimeStore();
const metadataStore = useMetadataStore();

const tasks = ref<IKeepUploadTask[]>([]);
const selectedTasks = ref<TKeepUploadTaskKey[]>([]);
const expanded = ref<string[]>([]);
const loading = ref(false);
const tableKey = ref(0); // 用于强制刷新表格
const editDialog = ref(false);
const editingTask = ref<IKeepUploadTask>();
const editDownloaderId = ref("");
const editSavePath = ref("");
const editLabel = ref("");
const editDownloader = computed(() => metadataStore.downloaders[editDownloaderId.value]);
const editSavePathItems = computed(() => editDownloader.value?.suggestFolders ?? []);
const editLabelItems = computed(() => editDownloader.value?.suggestTags ?? []);

function publishMcpState() {
  setMcpPageState("reseed", {
    route: "KeepUploadTask",
    visible: true,
    selectionIds: selectedTasks.value.map(String),
  });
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
  loading.value = true;
  try {
    tasks.value = await sendMessage("getKeepUploadTasks", undefined);
  } catch (e) {
    console.error("Failed to load keep upload tasks:", e);
    tasks.value = [];
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  loadTasks();
  publishMcpState();
});
watch(selectedTasks, publishMcpState, { deep: true });
onBeforeUnmount(() => clearMcpPageState("reseed"));

async function deleteTask(task: IKeepUploadTask) {
  if (!confirm(t("KeepUploadTask.deleteConfirm"))) return;

  try {
    await sendMessage("executePtpCommand", { command: "reseed.delete", input: { taskId: task.id }, source: "ui" });
    tasks.value = tasks.value.filter((t) => t.id !== task.id);
    selectedTasks.value = selectedTasks.value.filter((id) => id !== task.id);
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteSuccess"), { color: "success" });
  } catch (e) {
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteError"), { color: "error" });
  }
}

async function deleteSelectedTasks() {
  if (selectedTasks.value.length === 0) return;
  if (!confirm(t("KeepUploadTask.deleteSelectedConfirm", { count: selectedTasks.value.length }))) return;

  try {
    const selectedIds = new Set(selectedTasks.value);
    for (const taskId of selectedIds) {
      await sendMessage("executePtpCommand", { command: "reseed.delete", input: { taskId }, source: "ui" });
    }
    tasks.value = tasks.value.filter((task) => !selectedIds.has(task.id));
    selectedTasks.value = [];
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteSuccess"), { color: "success" });
  } catch (e) {
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteError"), { color: "error" });
  }
}

async function clearAllTasks() {
  if (!confirm(t("KeepUploadTask.clearConfirm"))) return;

  try {
    await sendMessage("executePtpCommand", { command: "reseed.clear", input: {}, source: "ui" });
    tasks.value = [];
    selectedTasks.value = [];
    runtimeStore.showSnakebar(t("KeepUploadTask.clearSuccess"), { color: "success" });
  } catch (e) {
    runtimeStore.showSnakebar(t("KeepUploadTask.clearError"), { color: "error" });
  }
}

// 发送种子到下载器
async function sendTorrentsToDownloader(task: IKeepUploadTask, items: IKeepUploadTask["items"]) {
  if (items.length === 0) return;

  const downloader = metadataStore.downloaders[task.downloadOptions.downloaderId];
  if (!downloader) {
    runtimeStore.showSnakebar("下载器不存在", { color: "error" });
    return;
  }

  try {
    const downloadOptions: IDownloadTorrentOption[] = [];
    for (const item of items) {
      const now = new Date();
      const replacements: Record<string, string> = {
        "torrent.title": item.title,
        "torrent.subTitle": item.subTitle ?? "",
        "torrent.category": String(item.category ?? ""),
        "torrent.site": item.site,
        "torrent.siteName": await metadataStore.getSiteName(item.site),
        "date:YYYY": formatDate(now, "yyyy"),
        "date:MM": formatDate(now, "MM"),
        "date:DD": formatDate(now, "dd"),
      };
      const addTorrentOptions: CAddTorrentOptions = {
        localDownload: true,
        // 与普通下载保持一致：是否暂停由下载器的“自动开始”设置决定。
        addAtPaused: !(downloader.feature?.DefaultAutoStart ?? true),
        savePath: task.downloadOptions.savePath || "",
        ...task.downloadOptions.addTorrentOptions,
      };

      for (const key of ["savePath", "label"] as const) {
        if (!addTorrentOptions[key]) continue;
        for (const [templateKey, value] of Object.entries(replacements)) {
          addTorrentOptions[key] = addTorrentOptions[key]!.replaceAll(`$${templateKey}$`, value);
        }
      }

      downloadOptions.push({
        torrent: {
          site: item.site,
          title: item.title,
          subTitle: item.subTitle,
          link: item.url,
          // item.link 是详情页；下载链接为空时，后台需要它来动态解析真实下载地址。
          url: item.link,
          size: item.size,
        },
        downloaderId: task.downloadOptions.downloaderId,
        addTorrentOptions,
      });
    }
    const result = await dispatchDownloadOptions(downloadOptions);
    if (result.failedCount > 0) throw new Error(`${result.failedCount}/${result.totalCount}`);
    runtimeStore.showSnakebar(t("KeepUploadTask.sendSingleSuccess"), { color: "success" });
  } catch (e) {
    const rawReason = e instanceof Error ? e.message : String(e);
    const reason = rawReason.trim() === "Fails." ? t("KeepUploadTask.qBittorrentLegacyFails") : rawReason;
    runtimeStore.showSnakebar(t("KeepUploadTask.sendSingleErrorWithReason", { reason }), { color: "error" });
  }
}

function applyResolvedDownloadTarget(task: IKeepUploadTask) {
  const target = resolveSiteDownloadTarget(metadataStore, task.items[0]?.site);
  if (target.requiresSelection || !target.downloaderId || !target.downloader) return false;

  task.downloadOptions = {
    ...task.downloadOptions,
    downloaderId: target.downloaderId,
    savePath: target.savePath || undefined,
    clientName: target.downloader.name,
    addTorrentOptions: {
      ...task.downloadOptions.addTorrentOptions,
      addAtPaused: !target.autoStart,
      label: target.label || undefined,
    },
  };
  return true;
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

  task.downloadOptions = {
    ...task.downloadOptions,
    downloaderId: editDownloaderId.value,
    savePath: editSavePath.value || undefined,
    clientName: downloader.name,
    addTorrentOptions: {
      ...task.downloadOptions.addTorrentOptions,
      addAtPaused: !(downloader.feature?.DefaultAutoStart ?? true),
      label: editLabel.value || undefined,
    },
  };

  try {
    await sendMessage("updateKeepUploadTask", task);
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

  // 将选中的种子移动到第一位，并让任务摘要及下载目标跟随新的基准种子。
  const item = task.items.splice(itemIndex, 1)[0];
  task.items.unshift(item);
  task.title = item.title;
  task.size = item.size;
  applyResolvedDownloadTarget(task);

  // 更新任务存储
  try {
    await sendMessage("updateKeepUploadTask", task);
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
  const items = task.items.slice(0, 1);
  sendTorrentsToDownloader(task, items);
}

// 发送其他种子到下载器
function sendOtherTorrents(task: IKeepUploadTask) {
  if (task.items.length <= 1) return;
  if (!confirm(t("KeepUploadTask.sendConfirm", { count: task.items.length - 1 }))) return;
  const items = task.items.slice(1);
  sendTorrentsToDownloader(task, items);
}

// 发送所有种子到下载器
function sendAllTorrents(task: IKeepUploadTask) {
  if (!confirm(t("KeepUploadTask.sendConfirm", { count: task.items.length }))) return;
  const items = task.items.slice(0);
  sendTorrentsToDownloader(task, items);
}

// 复制下载链接
async function copyLinksToClipboard(task: IKeepUploadTask) {
  const urls = task.items.map((item) => item.url).join("\n");
  try {
    await navigator.clipboard.writeText(urls);
    runtimeStore.showSnakebar(t("KeepUploadTask.copySuccess", { count: task.items.length }), { color: "success" });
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
      :loading="loading"
      item-value="id"
      show-select
      show-expand
      class="keep-upload-table table-header-no-wrap elevation-1"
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
