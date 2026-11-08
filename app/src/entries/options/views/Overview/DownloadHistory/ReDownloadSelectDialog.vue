<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import type { CAddTorrentOptions } from "@ptd/downloader";

import { useResetableRef } from "@/options/directives/useResetableRef.ts";
import type { IDownloadTorrentOption, ITorrentDownloadMetadata } from "@/shared/types.ts";
import { sendMessage } from "@/messages.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { useConfigStore } from "@/options/stores/config.ts";
import type { DownloadMenuTarget } from "@/shared/downloadTarget.ts";
import type { SendTorrentSummary } from "@/options/components/SentToDownloaderDialog/utils.ts";
import { batchTorrentSizeBytes, shouldConfirmBatchSize } from "@/shared/downloadBatchPolicy.ts";
import { formatSize } from "@/options/utils.ts";

import DownloadTargetMenu from "@/options/components/DownloadTargetMenu.vue";

const { t } = useI18n();
const runtimeStore = useRuntimeStore();
const configStore = useConfigStore();

const showDialog = defineModel<boolean>();
const emit = defineEmits<{
  (e: "reDownloadComplete"): void;
}>();

const { torrentItems } = defineProps<{
  torrentItems: ITorrentDownloadMetadata[];
}>();

type TReDownloadType = "old" | "local" | "downloader";

const { ref: isReDownloading, reset: resetIsReDownloading } = useResetableRef<Record<TReDownloadType, boolean>>(() => ({
  old: false,
  local: false,
  downloader: false,
}));

const disableLocalDownload = ref<boolean>(false);
const downloadTorrents = computed(() => torrentItems.map((item) => item.torrent));

const btnItem: Record<TReDownloadType, { icon: string; color: string; title: string }> = {
  old: { icon: "mdi-reload", color: "indigo", title: t("DownloadHistory.ReDownloadSelectDialog.oldMethod") },
  local: { icon: "mdi-content-save", color: "orange", title: t("downloaderLabel.localDownload") },
  downloader: {
    icon: "mdi-cloud-download",
    color: "cyan",
    title: t("DownloadHistory.ReDownloadSelectDialog.selectDownloader"),
  },
};

function submitDownloadFinish(reDownloadType: TReDownloadType) {
  isReDownloading.value[reDownloadType] = false;
  emit("reDownloadComplete");
  showDialog.value = false;
}

function commandResultSummary(result: unknown, totalCount: number): SendTorrentSummary {
  const value = result && typeof result === "object" ? result as Record<string, unknown> : {};
  const status = typeof value.status === "string" ? value.status : "failed";
  if (status === "queued") {
    const pendingCount = typeof value.pendingCount === "number" ? value.pendingCount : totalCount;
    return { totalCount, successCount: 0, pendingCount, failedCount: 0 };
  }
  const successCount = typeof value.successCount === "number" ? value.successCount : status === "executed" ? totalCount : 0;
  const pendingCount = typeof value.pendingCount === "number" ? value.pendingCount : 0;
  const failedCount = typeof value.failedCount === "number" ? value.failedCount : Math.max(0, totalCount - successCount - pendingCount);
  return { totalCount, successCount, pendingCount, failedCount };
}

async function executeRetryCommand(items: IDownloadTorrentOption[]): Promise<SendTorrentSummary> {
  if (
    shouldConfirmBatchSize(
      items.map((item) => item.torrent),
      configStore.download.needConfirmWhenExceedSize,
      configStore.download.exceedSize,
      configStore.download.exceedSizeUnit,
    )
  ) {
    const totalSize = formatSize(batchTorrentSizeBytes(items.map((item) => item.torrent)));
    if (!window.confirm(`所选种子总体积约为 ${totalSize}，已超过 ${configStore.download.exceedSize} ${configStore.download.exceedSizeUnit}。是否继续推送？`)) {
      runtimeStore.showSnakebar("已取消批量推送", { color: "info" });
      return { totalCount: 0, successCount: 0, pendingCount: 0, failedCount: 0 };
    }
  }
  const result = await sendMessage("executePtpCommand", {
    command: "download_history.retry",
    input: { items },
    source: "ui",
  });
  const summary = commandResultSummary(result, items.length);
  runtimeStore.showSnakebar(
    summary.pendingCount > 0
      ? `已创建包含 ${summary.pendingCount} 项的后台下载任务`
      : summary.failedCount > 0
        ? `重新下载完成：成功 ${summary.successCount}，失败 ${summary.failedCount}`
        : `已重新下载 ${summary.successCount} 项`,
    { color: summary.failedCount > 0 ? "warning" : "success" },
  );
  return summary;
}

function buildRetryItems(reDownloadType: TReDownloadType): IDownloadTorrentOption[] {
  return torrentItems.map((history) => ({
    torrent: history.torrent,
    downloaderId: reDownloadType === "local" ? "local" : history.downloaderId,
    ...(reDownloadType !== "local" && history.downloaderId !== "local"
      ? { addTorrentOptions: (history.addTorrentOptions ?? {}) as CAddTorrentOptions }
      : {}),
  }));
}

async function reDownloadToTarget(target: DownloadMenuTarget): Promise<SendTorrentSummary> {
  return await executeRetryCommand(
    torrentItems.map((history) => ({
      torrent: history.torrent,
      downloaderId: target.downloaderId,
      addTorrentOptions: {
        localDownload: true,
        addAtPaused: !target.autoStart,
        savePath: target.savePath,
        label: target.label,
        uploadSpeedLimit: 0,
        advanceAddTorrentOptions: target.downloader.advanceAddTorrentOptions ?? {},
      },
    })),
  );
}

async function reDownload(reDownloadType: TReDownloadType) {
  isReDownloading.value[reDownloadType] = true;
  try {
    await executeRetryCommand(buildRetryItems(reDownloadType));
  } finally {
    submitDownloadFinish(reDownloadType);
  }
}

function dialogEnter() {
  resetIsReDownloading();

  // 如果传入的种子列表中有 magnet 链接，则禁用本地下载按钮
  disableLocalDownload.value = torrentItems.some((t) => t?.torrent?.link?.startsWith("magnet:"));
}
</script>

<template>
  <v-dialog
    v-if="showDialog"
    v-model="showDialog"
    :aria-label="t('DownloadHistory.ReDownloadSelectDialog.title', [torrentItems.length])"
    max-width="600"
    @after-enter="dialogEnter"
  >
    <v-card>
      <v-card-title class="pa-0">
        <v-toolbar color="primary">
          <v-toolbar-title>{{
            t("DownloadHistory.ReDownloadSelectDialog.title", [torrentItems.length])
          }}</v-toolbar-title>
          <template #append>
            <v-btn icon="mdi-close" :title="t('common.dialog.close')" @click="showDialog = false" />
          </template>
        </v-toolbar>
      </v-card-title>
      <v-card-text class="pa-1">
        <v-list>
          <v-list-item v-for="(value, key) in btnItem" :key="key">
            <DownloadTargetMenu
              v-if="key === 'downloader'"
              class="w-100"
              :title="value.title"
              :torrent-items="downloadTorrents"
              :on-target-selected="reDownloadToTarget"
              @done="() => submitDownloadFinish('downloader')"
            >
              <template #activator="{ disabled, loading, openMenu, status }">
                <v-btn
                  :disabled="disabled"
                  :loading="loading"
                  block
                  class="justify-start"
                  :color="value.color"
                  :prepend-icon="status === 'success' ? 'mdi-check' : status === 'error' ? 'mdi-close' : value.icon"
                  size="x-large"
                  variant="tonal"
                  @click="openMenu"
                >
                  {{ value.title }}
                </v-btn>
              </template>
            </DownloadTargetMenu>
            <v-btn
              v-else
              :loading="isReDownloading[key]"
              block
              class="justify-start"
              :color="value.color"
              :prepend-icon="value.icon"
              size="x-large"
              variant="tonal"
              @click="reDownload(key)"
            >
              {{ value.title }}
            </v-btn>
          </v-list-item>
        </v-list>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<style scoped lang="scss"></style>
