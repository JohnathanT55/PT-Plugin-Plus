<script setup lang="ts">
import { onBeforeUnmount, onMounted, shallowRef, ref } from "vue";
import { useI18n } from "vue-i18n";
import type { DataTableHeader } from "vuetify";

import { sendMessage } from "@/messages.ts";
import { ILoggerItem } from "@/shared/types.ts";
import { formatDate } from "@/options/utils.ts";
import type { IMcpConfirmationExecution } from "@/offscreen/utils/mcpConfirmation.ts";
import { inspectMcpConfirmationOutcome, mcpOperationOutcomeKey } from "@/shared/mcpOperationPresentation.ts";

const { t } = useI18n();
const logger = shallowRef<ILoggerItem[]>([]);
type Operation = {
  operationId: string; capability: string; source: string; summary: string; createdAt: number; updatedAt: number;
  status: string; result?: { status?: string; success?: boolean; totalCount?: number; successCount?: number; failedCount?: number; skippedCount?: number };
  error?: { code: string; message: string };
};
const operations = shallowRef<Operation[]>([]);
const pendingConfirmations = shallowRef<IMcpConfirmationExecution[]>([]);
const operationsLoading = ref(false);
const pendingAction = ref<string>();
const actionError = ref("");
const loadError = ref("");

const tableHeader = [
  { title: "ID", value: "id", width: 150 },
  { title: "Time", value: "time", width: 100 },
  { title: "Message", value: "msg" },
  { title: t("common.action"), value: "action", width: 150 },
] as DataTableHeader[];

const showLogDataDialog = ref<boolean>(false);
const logData = ref<ILoggerItem | null>(null);

function showLogDataDialogHandler(item: ILoggerItem) {
  logData.value = item;
  showLogDataDialog.value = true;
}

function loadLogger() {
  sendMessage("getLogger", undefined).then((res) => {
    logger.value = res;
  });
}

async function loadOperations() {
  if (operationsLoading.value) return;
  operationsLoading.value = true;
  try {
    const [records, pending] = await Promise.all([
      sendMessage("getMcpOperations", { limit: 100 }),
      sendMessage("getMcpPendingConfirmations", undefined),
    ]);
    operations.value = records;
    pendingConfirmations.value = pending;
    loadError.value = "";
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : t("Logger.operations.loadFailed");
  } finally {
    operationsLoading.value = false;
  }
}

function operationOutcomeLabel(item: Operation) {
  const key = mcpOperationOutcomeKey(item);
  return t(`Logger.operations.status.${key}`);
}

function operationStatusColor(item: Operation) {
  const outcome = mcpOperationOutcomeKey(item);
  return outcome === "success" ? "success" : outcome === "failed" || outcome === "partial" || outcome === "cancelled" || outcome === "expired" || outcome === "rejected" ? "error" : "warning";
}

function confirmationDiff(item: IMcpConfirmationExecution) {
  return Array.isArray(item.diff) ? item.diff.filter((entry): entry is { path: string; before?: unknown; after?: unknown } => Boolean(entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string")) : [];
}

async function confirmPending(item: IMcpConfirmationExecution) {
  if (pendingAction.value) return;
  pendingAction.value = item.confirmationId;
  actionError.value = "";
  try {
    const result = await sendMessage("confirmMcpAction", {
      confirmationId: item.confirmationId,
      capability: item.capability,
      input: item.input as Record<string, unknown>,
    });
    const outcome = inspectMcpConfirmationOutcome(result);
    if (outcome.succeeded) {
      pendingConfirmations.value = pendingConfirmations.value.filter((candidate) => candidate.confirmationId !== item.confirmationId);
    } else actionError.value = outcome.error ?? (outcome.status ? t(`Logger.operations.status.${outcome.status === "partial_failure" ? "partial" : "failed"}`) : t("Logger.operations.confirmFailed"));
    await loadOperations();
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : t("Logger.operations.confirmFailed");
  } finally {
    pendingAction.value = undefined;
  }
}

async function cancelPending(item: IMcpConfirmationExecution) {
  if (pendingAction.value) return;
  pendingAction.value = item.confirmationId;
  actionError.value = "";
  try {
    const cancelled = await sendMessage("cancelMcpAction", { confirmationId: item.confirmationId });
    if (!cancelled) actionError.value = t("Logger.operations.cancelUnavailable");
    await loadOperations();
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : t("Logger.operations.cancelUnavailable");
  } finally {
    pendingAction.value = undefined;
  }
}

let loggerInterval: ReturnType<typeof setInterval> | undefined;

onMounted(() => {
  loadLogger();
  void loadOperations();
  loggerInterval = setInterval(() => loadLogger(), 1000);
});

onBeforeUnmount(() => {
  if (loggerInterval) clearInterval(loggerInterval);
});
</script>

<template>
  <v-alert :title="t('route.About.Logger')" type="info" />

  <v-card class="my-4" variant="outlined">
    <v-card-title class="d-flex align-center">
      <span>{{ t("Logger.operations.pendingTitle") }}</span>
      <v-chip v-if="pendingConfirmations.length" class="ml-2" size="small" color="warning" variant="tonal">{{ pendingConfirmations.length }}</v-chip>
      <v-spacer />
      <v-btn icon="mdi-refresh" size="small" variant="text" :loading="operationsLoading" :aria-label="t('Logger.operations.refresh')" @click="loadOperations" />
    </v-card-title>
    <v-card-text class="pt-0">
      <v-alert v-if="loadError" class="mb-3" density="compact" type="error" variant="tonal">{{ loadError }}</v-alert>
      <v-alert v-if="actionError" class="mb-3" density="compact" type="error" variant="tonal">{{ actionError }}</v-alert>
      <v-alert v-if="!pendingConfirmations.length && !operationsLoading" density="compact" type="info" variant="tonal">{{ t("Logger.operations.emptyPending") }}</v-alert>
      <v-alert v-for="item in pendingConfirmations" :key="item.confirmationId" class="mb-2" density="compact" type="warning" variant="tonal">
        <div class="font-weight-medium">{{ item.summary }}</div>
        <div v-for="change in confirmationDiff(item)" :key="change.path" class="text-caption mt-1">
          <code>{{ change.path }}</code>：{{ String(change.before ?? t("Logger.operations.missing")) }} → {{ String(change.after ?? t("Logger.operations.missing")) }}
        </div>
        <div class="d-flex ga-2 mt-2">
          <v-btn size="small" color="primary" :disabled="Boolean(pendingAction)" :loading="pendingAction === item.confirmationId" @click="confirmPending(item)">{{ t("Logger.operations.confirm") }}</v-btn>
          <v-btn size="small" variant="text" :disabled="Boolean(pendingAction)" @click="cancelPending(item)">{{ t("Logger.operations.cancel") }}</v-btn>
          <span class="text-caption text-medium-emphasis align-self-center">{{ formatDate(item.expiresAt) }} {{ t("Logger.operations.expires") }}</span>
        </div>
      </v-alert>
    </v-card-text>
  </v-card>

  <v-card class="my-4" variant="outlined">
    <v-card-title class="d-flex align-center">
      <span>{{ t("Logger.operations.historyTitle") }}</span>
      <v-spacer />
      <v-btn icon="mdi-refresh" size="small" variant="text" :loading="operationsLoading" :aria-label="t('Logger.operations.refresh')" @click="loadOperations" />
    </v-card-title>
    <v-card-text class="pt-0">
      <v-alert v-if="!operations.length && !operationsLoading" density="compact" type="info" variant="tonal">{{ t("Logger.operations.emptyHistory") }}</v-alert>
      <v-table v-else density="comfortable">
        <thead><tr><th>{{ t("Logger.operations.time") }}</th><th>{{ t("Logger.operations.operation") }}</th><th>{{ t("Logger.operations.source") }}</th><th>{{ t("Logger.operations.outcome") }}</th><th>{{ t("Logger.operations.detailsColumn") }}</th></tr></thead>
        <tbody>
          <tr v-for="item in operations" :key="item.operationId">
            <td class="text-no-wrap">{{ formatDate(item.updatedAt) }}</td>
            <td>{{ item.summary || item.capability }}</td>
            <td>{{ item.source }}</td>
            <td><v-chip size="small" :color="operationStatusColor(item)" variant="tonal">{{ operationOutcomeLabel(item) }}</v-chip></td>
            <td class="text-medium-emphasis">{{ item.error?.message ?? (item.result?.status ?? "—") }}</td>
          </tr>
        </tbody>
      </v-table>
    </v-card-text>
  </v-card>

  <v-data-table
    :headers="tableHeader"
    :items="logger"
    :sort-by="[{ key: 'time', order: 'desc' }]"
    class="table-stripe table-header-no-wrap"
    hover
    must-sort
  >
    <template #item.id="{ item }">
      <code class="text-no-wrap">{{ item.id }}</code>
    </template>

    <template #item.time="{ item }">
      <span class="text-no-wrap">{{ formatDate(item.time!) }}</span>
    </template>

    <template #item.action="{ item }">
      <v-btn-group class="table-action" density="compact" variant="plain">
        <v-btn
          :title="t('Logger.action.details')"
          :disabled="typeof item.data === 'undefined'"
          color="info"
          size="small"
          icon="mdi-archive-search"
          @click="showLogDataDialogHandler(item.data)"
        />
      </v-btn-group>
    </template>
  </v-data-table>

  <v-dialog v-model="showLogDataDialog" :aria-label="t('Logger.action.details')" max-width="800px">
    <v-card>
      <v-toolbar color="blue-grey-darken-2" density="compact">
        <v-toolbar-title>{{ t("Logger.action.details") }}</v-toolbar-title>
        <template #append>
          <v-btn icon="mdi-close" :title="t('common.dialog.close')" @click="showLogDataDialog = false" />
        </template>
      </v-toolbar>
      <v-card-text>
        <pre>{{ logData }}</pre>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<style scoped lang="scss"></style>
