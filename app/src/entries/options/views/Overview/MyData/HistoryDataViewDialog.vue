<script setup lang="ts">
import { ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { saveAs } from "file-saver";
import type { IUserInfo, TSiteID } from "@ptd/site";
import type { DataTableHeader } from "vuetify";

import { sendMessage } from "@/messages.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import type { TUserInfoStorageSchema } from "@/shared/types.ts";
import { formatNumber, formatSize, formatDate } from "@/options/utils.ts";
import { fixUserInfo, formatRatio } from "./utils/format.ts";

import SiteName from "@/options/components/SiteName.vue";
import NavButton from "@/options/components/NavButton.vue";

const showDialog = defineModel<boolean>();
const { siteId } = defineProps<{
  siteId: TSiteID | null;
}>();
const { t } = useI18n();
const runtimeStore = useRuntimeStore();

const jsonData = ref<any>({});

interface IShowUserInfo extends IUserInfo {
  date: string;
  _selectable: boolean;
}

const siteHistoryData = shallowRef<IShowUserInfo[]>([]);
const tableHeader = [
  { title: t("common.date"), key: "date", align: "center" },
  { title: t("common.username"), key: "name", align: "center", sortable: false },
  { title: t("MyData.table.levelName"), key: "levelName", align: "start", sortable: false },
  { title: t("MyData.table.userData"), key: "uploaded", align: "end", sortable: false },
  { title: t("levelRequirement.ratio"), key: "ratio", align: "end", sortable: false },
  { title: t("levelRequirement.seeding"), key: "seeding", align: "end", sortable: false },
  { title: t("levelRequirement.seedingSize"), key: "seedingSize", align: "end", sortable: false },
  { title: t("levelRequirement.bonus"), key: "bonus", align: "end", sortable: false },
  { title: t("common.action"), key: "action", align: "center", width: 90, sortable: false },
] as DataTableHeader[];
const tableSelected = ref<string[]>([]);
const loadingHistory = ref(false);
const deleting = ref(false);
const showStoreDataDialog = ref(false);

function replaceHistory(history: TUserInfoStorageSchema[TSiteID] | undefined) {
  const today = formatDate(Date.now(), "yyyy-MM-dd");
  siteHistoryData.value = Object.entries(history ?? {}).map(([date, item]) => ({
    ...fixUserInfo(item),
    date,
    _selectable: date !== today,
  }));
  const available = new Set(siteHistoryData.value.filter((item) => item._selectable).map((item) => item.date));
  tableSelected.value = tableSelected.value.filter((date) => available.has(date));
  if (showStoreDataDialog.value) {
    const record = siteHistoryData.value.find(({ date }) => date === jsonData.value.date);
    if (record) viewStoreData(record);
    else showStoreDataDialog.value = false;
  }
}

watch([showDialog, () => siteId], ([visible, targetSite], _, onCleanup) => {
  siteHistoryData.value = [];
  tableSelected.value = [];
  showStoreDataDialog.value = false;
  loadingHistory.value = Boolean(visible && targetSite);
  if (!visible || !targetSite) return;

  let current = true;
  let receivedChange = false;
  const onStorageChanged: Parameters<typeof chrome.storage.local.onChanged.addListener>[0] = (changes) => {
    if (!current || !changes.userInfo) return;
    receivedChange = true;
    replaceHistory((changes.userInfo.newValue as TUserInfoStorageSchema | undefined)?.[targetSite]);
    loadingHistory.value = false;
  };
  chrome.storage.local.onChanged.addListener(onStorageChanged);
  onCleanup(() => {
    current = false;
    chrome.storage.local.onChanged.removeListener(onStorageChanged);
  });
  void sendMessage("getSiteUserInfo", targetSite)
    .then((history) => {
      if (current && !receivedChange) replaceHistory(history);
    })
    .catch(() => {
      if (current && !receivedChange) runtimeStore.showSnakebar(t("MyData.HistoryDataView.loadError"), { color: "error" });
    })
    .finally(() => {
      if (current) loadingHistory.value = false;
    });
}, { immediate: true });

async function deleteSiteUserInfo(dates: string[]) {
  if (!siteId || deleting.value) return;
  const today = formatDate(Date.now(), "yyyy-MM-dd");
  const deletableDates = dates.filter((date) => date !== today);
  if (!deletableDates.length || !confirm(t("MyData.HistoryDataView.deleteConfirm"))) return;
  deleting.value = true;
  try {
    await sendMessage("executePtpCommand", {
      command: "user_data.history_delete",
      input: { siteId, dates: deletableDates },
      source: "ui",
    });
  } catch {
    runtimeStore.showSnakebar(t("MyData.HistoryDataView.deleteError"), { color: "error" });
  } finally {
    deleting.value = false;
  }
}

function viewStoreData({ _selectable, ...record }: IShowUserInfo) {
  jsonData.value = record;
  showStoreDataDialog.value = true;
}

function exportSiteHistoryData() {
  let exportData = siteHistoryData.value;
  if (tableSelected.value.length > 0) {
    exportData = siteHistoryData.value.filter((item) => tableSelected.value.includes(item.date));
  }

  const records = exportData.map(({ _selectable, ...record }) => record);
  const blob = new Blob([JSON.stringify(records, null, 2)], { type: "application/json" });
  saveAs(blob, "ptpp-user-history.json");
}
</script>

<template>
  <v-dialog
    v-model="showDialog"
    :aria-label="t('MyData.HistoryDataView.title')"
    width="1200"
  >
    <v-card>
      <v-card-title class="pa-0">
        <v-toolbar color="blue-grey-darken-2">
          <v-toolbar-title>
            {{ t("MyData.HistoryDataView.title") }} @ <SiteName :site-id="siteId!" class="" tag="span" />
          </v-toolbar-title>
          <template #append>
            <v-btn icon="mdi-close" :title="t('common.dialog.close')" @click="showDialog = false" />
          </template>
        </v-toolbar>
      </v-card-title>
      <v-divider />
      <v-card-text>
        <v-data-table
          v-model="tableSelected"
          :headers="tableHeader"
          :items="siteHistoryData"
          :loading="loadingHistory"
          :sort-by="[{ key: 'date', order: 'desc' }]"
          class="table-stripe"
          hover
          item-selectable="_selectable"
          item-value="date"
          items-per-page="10"
          show-select
        >
          <!-- -->
          <template #item.date="{ item }">
            <span class="text-no-wrap">{{ item.date }}</span>
          </template>

          <!-- 用户名，用户ID -->
          <template #item.name="{ item }">
            <span :title="item.id as string" class="text-no-wrap">{{ item.name ?? "-" }}</span>
          </template>

          <!-- 等级 -->
          <template #item.levelName="{ item }">
            <span class="text-no-wrap">{{ item.levelName ?? "-" }}</span>
          </template>

          <!-- 上传、下载 -->
          <template #item.uploaded="{ item }">
            <v-container>
              <v-row class="flex-nowrap" justify="end">
                <span class="text-no-wrap">
                  {{ typeof item.uploaded !== "undefined" ? formatSize(item.uploaded) : "-" }}
                </span>
                <v-icon color="green-darken-4" icon="mdi-chevron-up" small></v-icon>
              </v-row>
              <v-row class="flex-nowrap" justify="end">
                <span class="text-no-wrap">
                  {{ typeof item.downloaded !== "undefined" ? formatSize(item.downloaded) : "-" }}
                </span>
                <v-icon color="red-darken-4" icon="mdi-chevron-down" small></v-icon>
              </v-row>
            </v-container>
          </template>

          <!-- 分享率 -->
          <template #item.ratio="{ item }">
            <span class="text-no-wrap">{{ formatRatio(item) }}</span>
          </template>

          <!-- 发布数 -->
          <template #item.uploads="{ item }">
            <span class="text-no-wrap">{{ item.uploads ?? "-" }}</span>
          </template>

          <!-- 做种数 -->
          <template #item.seeding="{ item }">
            <span class="text-no-wrap">{{ item.seeding ?? "-" }}</span>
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
              <v-row justify="end" align="center">
                <span class="text-no-wrap">{{ item.bonus ? formatNumber(item.bonus) : "-" }}</span>
              </v-row>
              <v-row justify="end" align="center">
                <span class="text-no-wrap">{{ item.seedingBonus ? formatNumber(item.seedingBonus) : "-" }}</span>
              </v-row>
            </v-container>
          </template>

          <!-- 操作 -->
          <template #item.action="{ item }">
            <v-btn-group variant="text">
              <!-- 查看原始记录 -->
              <v-btn
                :title="t('MyData.HistoryDataView.action.viewRaw')"
                icon="mdi-eye"
                size="small"
                @click="() => viewStoreData(item)"
              ></v-btn>

              <!-- 删除 -->
              <v-btn
                :disabled="deleting || !item._selectable"
                :title="t('common.remove')"
                color="error"
                icon="mdi-delete"
                size="small"
                @click="() => deleteSiteUserInfo([item.date])"
              ></v-btn>
            </v-btn-group>
          </template>

          <template #footer.prepend>
            <NavButton
              :disabled="deleting || tableSelected.length === 0"
              color="error"
              icon="mdi-delete"
              :text="t('common.remove')"
              @click="deleteSiteUserInfo(tableSelected)"
            />
            <NavButton :disabled="loadingHistory || !siteHistoryData.length" color="info" icon="mdi-export" :text="t('common.export')" @click="exportSiteHistoryData" />
            <v-spacer />
          </template>
        </v-data-table>
      </v-card-text>
    </v-card>

    <v-dialog v-model="showStoreDataDialog" :aria-label="t('MyData.HistoryDataView.action.viewRaw')" width="800">
      <v-card>
        <v-toolbar color="blue-grey-darken-2" density="compact">
          <v-toolbar-title>{{ t("MyData.HistoryDataView.action.viewRaw") }}</v-toolbar-title>
          <template #append>
            <v-btn icon="mdi-close" :title="t('common.dialog.close')" @click="showStoreDataDialog = false" />
          </template>
        </v-toolbar>
        <v-card-text>
          <pre> {{ JSON.stringify(jsonData, null, 2) }}</pre>
        </v-card-text>
      </v-card>
    </v-dialog>
  </v-dialog>
</template>

<style scoped lang="scss"></style>
