<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useTemplateRef, computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import { saveAs } from "file-saver";
import type { DataTableHeader, DataTableSortItem } from "vuetify";
import { projectMcpTableSort } from "@/shared/mcpPageState.ts";

import { useMetadataStore } from "@/options/stores/metadata.ts";
import { useConfigStore } from "@/options/stores/config.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { formatDate } from "@/options/utils.ts";
import type { TSolutionKey } from "@/shared/types.ts";

import EditDialog from "./EditDialog.vue";
import SolutionLabel from "./SolutionLabel.vue";
import DeleteDialog from "@/options/components/DeleteDialog.vue";
import NavButton from "@/options/components/NavButton.vue";
import { clearMcpPageState, setMcpPageState } from "@/options/utils/aiContext.ts";

const { t } = useI18n();
const configStore = useConfigStore();
const runtimeStore = useRuntimeStore();
const metadataStore = useMetadataStore();

const showEditDialog = ref(false);
const showDeleteDialog = ref(false);
const solutionId = ref<TSolutionKey>("");

const tableSelected = ref<TSolutionKey[]>([]);
// Keep the existing defaults without persisting the page's custom sort order.
const tableSortBy = ref<DataTableSortItem[]>([{ key: "enabled", order: "desc" }, { key: "sort", order: "desc" }]);
const tablePage = ref(1);
const tableHeader = [
  { title: "№", key: "sort", align: "center", width: 150 },
  { title: t("common.name"), key: "name", align: "start", width: 150 },
  {
    title: t("SetSearchSolution.solution"),
    key: "solution",
    align: "start",
    minWidth: 400,
    sortable: false,
  },
  { title: t("SetSearchSolution.table.enable"), key: "enabled", align: "center", width: 120 },
  { title: t("SetSearchSolution.table.default"), key: "isDefault", align: "center", width: 120, sortable: false },
  { title: t("common.action"), key: "action", sortable: false, width: 200 },
] as DataTableHeader[];
const tableFilter = ref("");

function activeFormId() {
  if (!showEditDialog.value) return undefined;
  return solutionId.value ? `search-solution.edit:${solutionId.value}` : "search-solution.add";
}

function publishMcpState() {
  setMcpPageState("settings-search-solution", {
    route: "SetSearchSolution",
    visible: true,
    selectionIds: tableSelected.value.map(String),
    filters: tableFilter.value ? { query: tableFilter.value } : undefined,
    sortBy: projectMcpTableSort(tableSortBy.value),
    page: tablePage.value,
    itemsPerPage: configStore.tableBehavior.SetSearchSolution.itemsPerPage,
    columns: tableHeader.flatMap((header) => (typeof header.key === "string" ? [header.key] : [])),
    ...(activeFormId() ? { formId: activeFormId() } : {}),
  });
}

function addSearchSolution() {
  editSearchSolution("");
}

function editSearchSolution(toEditSolutionId: TSolutionKey) {
  solutionId.value = toEditSolutionId;
  showEditDialog.value = true;
}

const importFileInputRef = useTemplateRef<HTMLInputElement>("importFile");
function importSearchSolution(e: Event) {
  if (e.target instanceof HTMLInputElement && e.target.files && e.target.files.length > 0) {
    for (const file of e.target.files) {
      const r = new FileReader();
      r.onload = (e: any) => {
        try {
          const result = JSON.parse(e.target.result);
          void metadataStore.importSearchSolutions(result).catch(() => {
            runtimeStore.showSnakebar("导入搜索方案失败，请检查文件内容", { color: "error" });
          });
        } catch (error) {
          runtimeStore.showSnakebar("Invalid JSON format when import search solution", { color: "error" });
        }
      };
      r.onerror = () => {
        runtimeStore.showSnakebar("Invalid JSON format when load import file", { color: "error" });
      };
      r.readAsText(file);
    }
  }
}

async function exportSearchSolutions(solutionIds: TSolutionKey[]) {
  if (!solutionIds.length) {
    runtimeStore.showSnakebar("No solutions to export", { color: "error" });
    return;
  }
  const result = await metadataStore.exportSearchSolutions(solutionIds) as { text?: string };
  if (result?.text) {
    saveAs(new Blob([result.text], { type: "application/json" }), `search-solutions-export-${formatDate(new Date(), "yyyyMMdd'T'HHmm")}.json`);
  }
}

const toDeleteIds = ref<TSolutionKey[]>([]);
function deleteSearchSolutions(solutionIds: TSolutionKey[]) {
  toDeleteIds.value = solutionIds;
  showDeleteDialog.value = true;
}

async function confirmDeleteSearchSolution(solutionId: TSolutionKey) {
  return await metadataStore.removeSearchSolution(solutionId);
}

async function simplePatchSearchSolution(solutionId: TSolutionKey, value: boolean) {
  await metadataStore.setSearchSolutionEnabled(solutionId, value);
}

async function setDefaultSearchSolution(toDefault: boolean, solutionId: TSolutionKey) {
  await metadataStore.setDefaultSearchSolution(toDefault ? solutionId : null);
}

const isAllSolutionDefault = computed(() => metadataStore.defaultSolutionId === "default");

async function copySearchSolution(solutionId: TSolutionKey) {
  const toCopy = await metadataStore.getSearchSolution(solutionId);
  if (!toCopy) return;

  const newSearchSolutionName = prompt(
    t("SetSearchSolution.newSolutionNamePrompt"),
    `Copy of ${toCopy.name ?? toCopy.id}`,
  );
  if (newSearchSolutionName) {
    await metadataStore.copySearchSolution(solutionId, newSearchSolutionName);
  }
}

onMounted(publishMcpState);
watch([tableSelected, tableFilter, tablePage, tableSortBy, showEditDialog, solutionId, () => configStore.tableBehavior.SetSearchSolution.itemsPerPage], publishMcpState, { deep: true });
onBeforeUnmount(() => clearMcpPageState("settings-search-solution"));
</script>

<template>
  <v-alert :title="t('route.Settings.SetSearchSolution')" type="info" />
  <v-card>
    <v-card-title class="ptpp-page-toolbar">
      <v-row class="ma-0">
        <NavButton :text="t('common.btn.add')" color="success" icon="mdi-plus" @click="addSearchSolution" />

        <NavButton
          :disabled="tableSelected.length === 0"
          :text="t('common.remove')"
          color="error"
          icon="mdi-minus"
          @click="deleteSearchSolutions(tableSelected)"
        />

        <v-divider class="mx-2" inset vertical />

        <input
          ref="importFile"
          accept="application/json"
          multiple
          style="display: none"
          type="file"
          @change="importSearchSolution"
        />

        <NavButton
          color="info"
          icon="mdi-import"
          :text="t('common.import')"
          @click="() => importFileInputRef?.click()"
        />
        <NavButton
          :disabled="tableSelected.length === 0"
          color="info"
          icon="mdi-export"
          :text="t('common.export')"
          @click="() => exportSearchSolutions(tableSelected)"
        />

        <v-divider class="mx-2" inset vertical />

        <NavButton :text="t('common.howToUse')" color="light-blue" disabled icon="mdi-help-circle" />

        <v-spacer />

        <v-text-field
          v-model="tableFilter"
          append-icon="mdi-magnify"
          clearable
          density="compact"
          hide-details
          :label="t('common.search')"
          max-width="500"
          single-line
        />
      </v-row>
    </v-card-title>

    <v-data-table
      v-model="tableSelected"
      :filter-keys="['name']"
      :headers="tableHeader"
      :items="metadataStore.getSearchSolutions"
      :items-per-page="configStore.tableBehavior.SetSearchSolution.itemsPerPage"
      v-model:page="tablePage"
      :search="tableFilter"
      v-model:sort-by="tableSortBy"
      class="table-stripe table-header-no-wrap"
      hover
      item-value="id"
      :multi-sort="configStore.enableTableMultiSort"
      show-select
      @update:itemsPerPage="(v: number) => configStore.updateTableBehavior('SetSearchSolution', 'itemsPerPage', v)"
    >
      <!-- 这里预设一个固定的默认搜索方案 -->
      <template #body.prepend>
        <tr class="v-data-table__tr">
          <td class="v-data-table__td" colspan="2"></td>
          <td class="v-data-table__td">{{ t("layout.header.searchPlan.all") }}</td>
          <td class="v-data-table__td">
            <v-chip class="mb-1 mr-1 h-auto py-1" color="light-blue" label prepend-icon="mdi-refresh-auto" size="small">
              {{ t("SetSearchSolution.table.autoGenerate") }}
            </v-chip>
          </td>
          <td class="v-data-table__td v-data-table-column--align-center">
            <v-switch
              :aria-label="
                t('common.accessibility.settingForItem', {
                  setting: t('SetSearchSolution.table.enable'),
                  name: t('layout.header.searchPlan.all'),
                })
              "
              class="table-switch-btn"
              disabled
              hide-details
            />
          </td>
          <td class="v-data-table__td v-data-table-column--align-center">
            <v-switch
              :model-value="isAllSolutionDefault"
              :aria-label="
                t('common.accessibility.settingForItem', {
                  setting: t('SetSearchSolution.table.default'),
                  name: t('layout.header.searchPlan.all'),
                })
              "
              class="table-switch-btn"
              color="success"
              hide-details
              readonly
            />
          </td>
          <td class="v-data-table__td">
            <v-btn-group class="table-action" density="compact" variant="plain">
              <v-btn
                :title="t('SetSearchSolution.copy')"
                color="success"
                icon="mdi-content-copy"
                size="small"
                @click="copySearchSolution('default')"
              />
            </v-btn-group>
          </td>
        </tr>
      </template>

      <template #item.solution="{ item }">
        <SolutionLabel :closable="false" :group-props="{ column: true }" :solutions="item.solutions" />
      </template>

      <template #item.enabled="{ item }">
        <v-switch
          v-model="item.enabled"
          :aria-label="
            t('common.accessibility.settingForItem', { setting: t('SetSearchSolution.table.enable'), name: item.name })
          "
          class="table-switch-btn"
          color="success"
          hide-details
          @update:model-value="(v) => simplePatchSearchSolution(item.id, v as boolean)"
        />
      </template>

      <template #item.isDefault="{ item }">
        <v-switch
          v-model="item.isDefault"
          :aria-label="
            t('common.accessibility.settingForItem', { setting: t('SetSearchSolution.table.default'), name: item.name })
          "
          class="table-switch-btn"
          color="success"
          hide-details
          @update:model-value="(v) => setDefaultSearchSolution(v as boolean, item.id)"
        />
      </template>

      <template #item.action="{ item }">
        <v-btn-group class="table-action" density="compact" variant="plain">
          <v-btn
            :title="t('SetSearchSolution.copy')"
            size="small"
            color="success"
            icon="mdi-content-copy"
            @click="copySearchSolution(item.id)"
          />
          <v-btn
            :title="t('common.edit')"
            color="info"
            icon="mdi-pencil"
            size="small"
            @click="() => editSearchSolution(item.id)"
          />
          <v-btn
            :title="t('common.export')"
            size="small"
            color="info"
            icon="mdi-export"
            @click="exportSearchSolutions([item.id])"
          />
          <v-btn
            :title="t('common.remove')"
            color="error"
            icon="mdi-delete"
            size="small"
            @click="() => deleteSearchSolutions([item.id])"
          >
          </v-btn>
        </v-btn-group>
      </template>
    </v-data-table>
  </v-card>

  <EditDialog v-model="showEditDialog" :solution-id="solutionId" />
  <DeleteDialog v-model="showDeleteDialog" :to-delete-ids="toDeleteIds" :confirm-delete="confirmDeleteSearchSolution" />
</template>

<style scoped lang="scss"></style>
