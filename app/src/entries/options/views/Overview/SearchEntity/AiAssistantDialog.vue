<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { sendMessage } from "@/messages.ts";
import { inspectAiConfirmationResult, type IAiAssistRequest, type IAiAssistResponse } from "@/shared/aiAssistant.ts";
import { mcpOperationLabel, mcpOperationOutcomeKey, visibleMcpConfirmationDiff } from "@/shared/mcpOperationPresentation.ts";
import { useAiSession } from "@/options/utils/aiSession.ts";
import MarkdownContent from "./utils/MarkdownContent.vue";

type Context = NonNullable<IAiAssistRequest["context"]>;
const props = defineProps<{
  modelValue: boolean;
  searchKey?: string;
  torrentTitles?: Context["torrentTitles"];
  torrentResults?: Context["torrentResults"];
  siteSummary?: Context["siteSummary"];
  page?: Context["page"];
  pageInstanceId?: Context["pageInstanceId"];
  selection?: Context["selection"];
  suggestions?: string[];
}>();
const emit = defineEmits<{ "update:modelValue": [value: boolean] }>();
const { t } = useI18n();
const session = useAiSession();
const { prompt, messages: conversationMessages } = session;
const errorMessage = ref("");
const loading = ref(false);
const pendingConfirmations = ref<NonNullable<IAiAssistResponse["pendingConfirmations"]>>([]);
const pendingActionId = ref<string>();
const pendingActionType = ref<"confirm" | "cancel">();
const actionFeedback = ref<{ type: "success" | "error"; message: string }>();
const confirmationErrors = ref<Record<string, string>>({});
type OperationSummary = {
  operationId: string;
  capability: string;
  source: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
  status: string;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
};
const recentOperations = ref<OperationSummary[]>([]);
const operationsLoading = ref(false);
// The full audit list lives on the log page; the panel only shows a one-line summary until expanded.
const operationsExpanded = ref(false);
function diffChanges(item: NonNullable<IAiAssistResponse["pendingConfirmations"]>[number]) {
  return visibleMcpConfirmationDiff(item.diff, { translate: (key) => t(key) });
}
const chatLog = ref<HTMLElement>();
const input = ref<{ focus: () => void }>();
let disposed = false;
let scrollFrame: number | undefined;
let pendingRefreshTimer: ReturnType<typeof setInterval> | undefined;
let pendingRefreshInFlight = false;

function stopPendingRefresh() {
  if (pendingRefreshTimer !== undefined) {
    clearInterval(pendingRefreshTimer);
    pendingRefreshTimer = undefined;
  }
}

function startPendingRefresh() {
  stopPendingRefresh();
  pendingRefreshTimer = setInterval(() => {
    if (!disposed && props.modelValue && !pendingActionId.value) void hydratePendingConfirmations();
  }, 2_000);
}

async function scrollChatToLatest() {
  await nextTick();
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined;
    if (chatLog.value) chatLog.value.scrollTop = chatLog.value.scrollHeight;
  });
}

const contextLabel = computed(() => {
  if (props.siteSummary?.length) return t("aiAssistant.siteContext", { count: props.siteSummary.length });
  if (props.searchKey?.trim()) return t("aiAssistant.searchContext", { value: props.searchKey });
  return "";
});

function close() {
  emit("update:modelValue", false);
}
function clearConversation() {
  void clearConversationAndConfirmations();
}
async function clearConversationAndConfirmations() {
  const existingConfirmations = [...pendingConfirmations.value];
  session.clear();
  errorMessage.value = "";
  confirmationErrors.value = {};
  actionFeedback.value = undefined;
  if (existingConfirmations.length) {
    pendingActionId.value = "__clear__";
    pendingActionType.value = "cancel";
    const results = await Promise.allSettled(
      existingConfirmations.map((item) => sendMessage("cancelMcpAction", { confirmationId: item.confirmationId })),
    );
    const retained = existingConfirmations.filter((_, index) => {
      const result = results[index];
      return result.status === "rejected" || result.value !== true;
    });
    pendingConfirmations.value = retained;
    confirmationErrors.value = Object.fromEntries(
      retained.map((item) => [item.confirmationId, t("aiAssistant.changeCancelFailed")]),
    );
    actionFeedback.value = retained.length
      ? { type: "error", message: t("aiAssistant.changeClearPartial", { count: retained.length }) }
      : { type: "success", message: t("aiAssistant.changeCancelled") };
    pendingActionId.value = undefined;
    pendingActionType.value = undefined;
  }
  await nextTick();
  input.value?.focus();
}
function useSuggestion(suggestion: string) {
  session.expireIfNeeded();
  prompt.value = suggestion;
  void nextTick(() => input.value?.focus());
}

function mergePendingConfirmations(
  incoming: NonNullable<IAiAssistResponse["pendingConfirmations"]> | undefined,
) {
  const now = Date.now();
  const active = [...pendingConfirmations.value, ...(incoming ?? [])].filter(
    (item) => !item.expiresAt || item.expiresAt > now,
  );
  const byId = new Map(active.map((item) => [item.confirmationId, item]));
  pendingConfirmations.value = [...byId.values()];
  if (incoming?.length) {
    const nextErrors = { ...confirmationErrors.value };
    incoming.forEach((item) => delete nextErrors[item.confirmationId]);
    confirmationErrors.value = nextErrors;
  }
}

async function hydratePendingConfirmations() {
  if (pendingRefreshInFlight) return;
  pendingRefreshInFlight = true;
  try {
    const stored = await sendMessage("getMcpPendingConfirmations", undefined);
    const pending = Array.isArray(stored)
      ? stored.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const value = item as unknown as Record<string, unknown>;
          if (typeof value.confirmationId !== "string" || typeof value.capability !== "string" || typeof value.summary !== "string") return [];
          const input = value.input && typeof value.input === "object" && !Array.isArray(value.input) ? value.input as Record<string, unknown> : {};
          return [{
            confirmationId: value.confirmationId,
            capability: value.capability,
            input,
            summary: value.summary,
            diff: value.diff,
            expiresAt: typeof value.expiresAt === "number" ? value.expiresAt : 0,
          }];
        })
      : [];
    const validIds = new Set(pending.map((item) => item.confirmationId));
    // A card that disappeared expired or was decided elsewhere; refresh the
    // history line so it no longer shows the proposal as awaiting confirmation.
    const removed = pendingConfirmations.value.some((item) => !validIds.has(item.confirmationId));
    pendingConfirmations.value = pending;
    if (removed) void refreshOperationHistory();
    confirmationErrors.value = Object.fromEntries(Object.entries(confirmationErrors.value).filter(([id]) => validIds.has(id)));
  } catch {
    // A disconnected bridge simply leaves the current local list untouched.
  } finally {
    pendingRefreshInFlight = false;
  }
}

async function refreshOperationHistory() {
  if (operationsLoading.value) return;
  operationsLoading.value = true;
  try {
    const records = await sendMessage("getMcpOperations", { limit: 10 });
    recentOperations.value = Array.isArray(records) ? records.filter((item): item is OperationSummary =>
      Boolean(item && typeof item === "object" && typeof item.operationId === "string" && typeof item.summary === "string" && typeof item.status === "string"),
    ) : [];
  } catch {
    recentOperations.value = [];
  } finally {
    operationsLoading.value = false;
  }
}

function operationStatusLabel(operation: OperationSummary) {
  return t(`Logger.operations.status.${mcpOperationOutcomeKey(operation)}`);
}

function operationStatusColor(operation: OperationSummary) {
  const outcome = mcpOperationOutcomeKey(operation);
  return outcome === "success" ? "success" : outcome === "failed" || outcome === "partial" || outcome === "cancelled" || outcome === "expired" || outcome === "rejected" ? "error" : "warning";
}

function confirmationStatusMessage(status: string) {
  const supported = ["conflict", "invalid", "confirmation_required", "failed", "not_found", "cancelled", "partial_failure"];
  return supported.includes(status) ? t(`aiAssistant.changeStatus.${status}`) : t("aiAssistant.changeUnknown");
}

async function confirmChange(item: NonNullable<IAiAssistResponse["pendingConfirmations"]>[number]) {
  if (pendingActionId.value) return;
  pendingActionId.value = item.confirmationId;
  pendingActionType.value = "confirm";
  actionFeedback.value = undefined;
  try {
    const result = await sendMessage("confirmMcpAction", {
      confirmationId: item.confirmationId,
      capability: item.capability,
      input: item.input,
    });
    const outcome = inspectAiConfirmationResult(result);
    if (outcome.succeeded) {
      pendingConfirmations.value = pendingConfirmations.value.filter((candidate) => candidate.confirmationId !== item.confirmationId);
      const nextErrors = { ...confirmationErrors.value };
      delete nextErrors[item.confirmationId];
      confirmationErrors.value = nextErrors;
      actionFeedback.value = { type: "success", message: t("aiAssistant.changeApplied") };
      void refreshOperationHistory();
      return;
    }

    if (outcome.expired) {
      pendingConfirmations.value = pendingConfirmations.value.filter((candidate) => candidate.confirmationId !== item.confirmationId);
      actionFeedback.value = { type: "error", message: t("aiAssistant.changeExpired") };
    } else {
      confirmationErrors.value = {
        ...confirmationErrors.value,
        [item.confirmationId]: outcome.error || (outcome.status ? confirmationStatusMessage(outcome.status) : t("aiAssistant.changeUnknown")),
      };
    }
  } catch (error) {
    confirmationErrors.value = {
      ...confirmationErrors.value,
      [item.confirmationId]: error instanceof Error ? error.message : t("aiAssistant.changeUnknown"),
    };
  } finally {
    pendingActionId.value = undefined;
    pendingActionType.value = undefined;
    await hydratePendingConfirmations();
    void refreshOperationHistory();
  }
}

async function cancelChange(item: NonNullable<IAiAssistResponse["pendingConfirmations"]>[number]) {
  if (pendingActionId.value) return;
  pendingActionId.value = item.confirmationId;
  pendingActionType.value = "cancel";
  actionFeedback.value = undefined;
  try {
    const cancelled = await sendMessage("cancelMcpAction", { confirmationId: item.confirmationId });
    if (cancelled) {
      pendingConfirmations.value = pendingConfirmations.value.filter((candidate) => candidate.confirmationId !== item.confirmationId);
      const nextErrors = { ...confirmationErrors.value };
      delete nextErrors[item.confirmationId];
      confirmationErrors.value = nextErrors;
      actionFeedback.value = { type: "success", message: t("aiAssistant.changeCancelled") };
      void refreshOperationHistory();
    } else {
      pendingConfirmations.value = pendingConfirmations.value.filter((candidate) => candidate.confirmationId !== item.confirmationId);
      actionFeedback.value = { type: "error", message: t("aiAssistant.changeCancelUnavailable") };
    }
  } catch (error) {
    confirmationErrors.value = {
      ...confirmationErrors.value,
      [item.confirmationId]: error instanceof Error ? error.message : t("aiAssistant.changeCancelFailed"),
    };
  } finally {
    pendingActionId.value = undefined;
    pendingActionType.value = undefined;
    await hydratePendingConfirmations();
    void refreshOperationHistory();
  }
}

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) {
      stopPendingRefresh();
      return;
    }
    startPendingRefresh();
    session.expireIfNeeded();
    await hydratePendingConfirmations();
    await refreshOperationHistory();
    if (!conversationMessages.value.length && !prompt.value.trim() && props.suggestions?.[0]) {
      prompt.value = props.suggestions[0];
    }
    await scrollChatToLatest();
    input.value?.focus();
  },
  { immediate: true },
);
watch(
  () =>
    JSON.stringify([
      conversationMessages.value.length,
      loading.value,
      pendingConfirmations.value.map((item) => item.confirmationId),
      errorMessage.value,
      actionFeedback.value?.type,
      actionFeedback.value?.message,
      confirmationErrors.value,
    ]),
  scrollChatToLatest,
);

async function ask() {
  if (loading.value) return;
  session.expireIfNeeded();
  const userPrompt = prompt.value.trim();
  if (!userPrompt) {
    errorMessage.value = t("aiAssistant.empty");
    return;
  }
  const history = conversationMessages.value.map((message) => ({ ...message }));
  const token = session.beginTurn();
  session.submitTurn(token, userPrompt);
  loading.value = true;
  errorMessage.value = "";
  actionFeedback.value = undefined;
  try {
    const response = await sendMessage("runAiAssistant", {
      mode: "assist",
      conversationId: session.conversationId.value,
      prompt: userPrompt,
      history,
      context: {
        searchKey: props.searchKey,
        torrentTitles: props.torrentTitles,
        torrentResults: props.torrentResults,
        siteSummary: props.siteSummary,
        page: props.page,
        pageInstanceId: props.pageInstanceId,
        selection: props.selection,
      },
    });
    if (!disposed && session.completeTurn(token, userPrompt, response.text)) {
      mergePendingConfirmations(response.pendingConfirmations);
      void refreshOperationHistory();
    }
  } catch (error) {
    if (!disposed && session.revision.value === token) {
      errorMessage.value = error instanceof Error ? error.message : t("aiAssistant.testFailed");
    }
  } finally {
    loading.value = false;
  }
}
onBeforeUnmount(() => {
  disposed = true;
  stopPendingRefresh();
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
  session.dispose();
});
</script>

<template>
  <v-card
    v-if="modelValue"
    id="ptpp-ai-panel"
    class="ptpp-ai-panel"
    role="dialog"
    aria-modal="false"
    aria-labelledby="ptpp-ai-panel-title"
    elevation="12"
    @keydown.esc.stop="close"
  >
    <v-card-title class="d-flex align-center ga-2 ptpp-ai-panel__title">
      <v-icon icon="mdi-robot-outline" size="22" />
      <span id="ptpp-ai-panel-title" class="text-subtitle-1 text-truncate">{{ t("aiAssistant.dialogTitle") }}</span>
      <v-spacer />
      <v-btn
        icon="mdi-chat-plus-outline"
        size="small"
        variant="text"
        :title="t('aiAssistant.clearConversation')"
        :aria-label="t('aiAssistant.clearConversation')"
        :disabled="loading || Boolean(pendingActionId)"
        @click="clearConversation"
      />
      <v-btn icon="mdi-close" size="small" variant="text" :aria-label="t('aiAssistant.close')" @click="close" />
    </v-card-title>
    <div class="px-4 pb-2 text-caption text-medium-emphasis">{{ t("aiAssistant.sessionNotice") }}</div>
    <v-divider />
    <div ref="chatLog" class="ai-chat-log" role="log" aria-live="polite" :aria-label="t('aiAssistant.chatHistory')">
      <p v-if="conversationMessages.length === 0" class="text-body-2 text-medium-emphasis">
        {{ t("aiAssistant.conversationEmpty") }}
      </p>
      <div
        v-for="(message, index) in conversationMessages"
        :key="index"
        class="ai-chat-message"
        :class="'ai-chat-message--' + message.role"
      >
        <div class="text-caption text-medium-emphasis mb-1">
          {{ message.role === "user" ? t("aiAssistant.you") : t("aiAssistant.assistant") }}
        </div>
        <MarkdownContent :source="message.content" />
      </div>
      <div v-if="loading" class="ai-chat-message ai-chat-message--assistant ai-thinking-message" role="status">
        <div class="text-caption text-medium-emphasis mb-1">{{ t("aiAssistant.assistant") }}</div>
        <div class="d-flex align-center ga-2 text-body-2">
          <div class="ai-thinking-dots" aria-hidden="true"><span /><span /><span /></div>
          <span>{{ t("aiAssistant.thinking") }}</span>
        </div>
      </div>
      <v-alert v-if="errorMessage" class="ai-chat-notice" density="compact" type="error" variant="tonal">{{ errorMessage }}</v-alert>
      <section v-if="recentOperations.length" class="ai-operation-history" aria-label="最近操作记录">
        <div class="d-flex align-center ga-2">
          <v-btn
            class="ai-operation-toggle px-1"
            size="x-small"
            variant="text"
            :append-icon="operationsExpanded ? 'mdi-chevron-up' : 'mdi-chevron-down'"
            :aria-expanded="operationsExpanded"
            @click="operationsExpanded = !operationsExpanded"
          >
            {{ t("Logger.operations.historyTitle") }}（{{ recentOperations.length }}）
          </v-btn>
          <span v-if="!operationsExpanded" class="text-caption text-medium-emphasis text-truncate">
            {{ operationStatusLabel(recentOperations[0]) }} · {{ mcpOperationLabel(recentOperations[0].capability, recentOperations[0].summary) }}
          </span>
          <v-spacer />
          <v-btn v-if="operationsExpanded" icon="mdi-refresh" size="x-small" variant="text" :loading="operationsLoading" :aria-label="t('Logger.operations.refresh')" @click="refreshOperationHistory" />
        </div>
        <div v-for="operation in operationsExpanded ? recentOperations : []" :key="operation.operationId" class="ai-operation-row">
          <div class="d-flex align-center ga-2">
            <v-chip size="x-small" :color="operationStatusColor(operation)" variant="tonal">
              {{ operationStatusLabel(operation) }}
            </v-chip>
            <span class="text-caption text-truncate">{{ mcpOperationLabel(operation.capability, operation.summary) }}</span>
          </div>
          <div v-if="operation.error" class="text-caption text-medium-emphasis mt-1">{{ operation.error.message }}</div>
        </div>
      </section>
      <v-alert
        v-for="item in pendingConfirmations"
        :key="item.confirmationId"
        class="ai-confirmation"
        density="compact"
        type="warning"
        variant="tonal"
      >
        <div class="font-weight-medium mb-2">{{ item.summary }}</div>
        <div v-for="change in diffChanges(item)" :key="change.path" class="text-caption mb-1">
          <span :title="change.path">{{ change.label }}</span>：{{ change.before }} → {{ change.after }}
        </div>
        <v-alert v-if="confirmationErrors[item.confirmationId]" class="mt-2" density="compact" type="error" variant="tonal">
          {{ confirmationErrors[item.confirmationId] }}
        </v-alert>
        <div class="d-flex ga-2 mt-2">
          <v-btn size="small" color="primary" :disabled="Boolean(pendingActionId || confirmationErrors[item.confirmationId])" :loading="pendingActionId === item.confirmationId && pendingActionType === 'confirm'" @click="confirmChange(item)">{{ t("aiAssistant.confirmChange") }}</v-btn>
          <v-btn size="small" variant="text" :disabled="Boolean(pendingActionId)" :loading="pendingActionId === item.confirmationId && pendingActionType === 'cancel'" @click="cancelChange(item)">{{ t("aiAssistant.cancelChange") }}</v-btn>
        </div>
      </v-alert>
      <v-alert v-if="actionFeedback" class="ai-chat-notice" density="compact" :type="actionFeedback.type" variant="tonal">
        {{ actionFeedback.message }}
      </v-alert>
    </div>
    <div class="ptpp-ai-panel__composer">
      <p v-if="contextLabel" class="text-caption text-medium-emphasis mb-2">{{ contextLabel }}</p>
      <div v-if="suggestions?.length" class="ai-suggestions" :aria-label="t('aiAssistant.suggestionsLabel')">
        <v-chip
          v-for="suggestion in suggestions"
          :key="suggestion"
          size="small"
          variant="tonal"
          class="ai-suggestion"
          @click="useSuggestion(suggestion)"
          >{{ suggestion }}</v-chip
        >
      </div>
      <v-textarea
        ref="input"
        v-model="prompt"
        :label="t('aiAssistant.prompt')"
        :placeholder="t('aiAssistant.promptPlaceholder')"
        density="compact"
        variant="outlined"
        class="mt-3"
        rows="3"
        no-resize
        counter="4000"
        maxlength="4000"
        @keydown.ctrl.enter.prevent="ask"
        @keydown.meta.enter.prevent="ask"
      />
      <div class="d-flex justify-end">
        <v-btn :loading="loading" :disabled="!prompt.trim()" color="primary" prepend-icon="mdi-send" @click="ask">{{
          t("aiAssistant.ask")
        }}</v-btn>
      </div>
    </div>
  </v-card>
</template>

<style scoped lang="scss">
.ptpp-ai-panel {
  position: fixed;
  z-index: 1000;
  right: 20px;
  bottom: 88px;
  width: min(420px, calc(100vw - 32px));
  height: min(620px, calc(100dvh - 164px));
  max-height: calc(100dvh - 164px);
  min-height: min(320px, calc(100dvh - 164px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
}
.ptpp-ai-panel__title {
  flex: 0 0 auto;
  padding: 8px 12px;
}
.ptpp-ai-panel__composer {
  flex: 0 0 auto;
  padding: 12px 16px;
  border-top: 1px solid rgba(var(--v-theme-on-surface), 0.12);
}
.ai-chat-log {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1 1 auto;
  min-height: 0;
  padding: 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.ai-chat-message {
  flex-shrink: 0;
  min-width: 0;
  max-width: 100%;
  border-radius: 8px;
  padding: 8px 10px;
  overflow-wrap: anywhere;
  background: rgba(var(--v-theme-on-surface), 0.06);
}
.ai-chat-message--user {
  align-self: flex-end;
  max-width: 90%;
  background: rgba(var(--v-theme-primary), 0.12);
}
.ai-confirmation {
  flex: 0 0 auto;
  width: 100%;
  overflow-wrap: anywhere;
  :deep(.v-alert__content) {
    min-width: 0;
  }
  :deep(code) {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
}
.ai-operation-history {
  flex: 0 0 auto;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(var(--v-theme-on-surface), 0.04);
}
.ai-operation-toggle {
  letter-spacing: normal;
  text-transform: none;
}
.ai-operation-row {
  margin-top: 6px;
}
.ai-operation-row + .ai-operation-row {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid rgba(var(--v-theme-on-surface), 0.08);
}
.ai-chat-notice {
  flex: 0 0 auto;
  width: 100%;
  overflow-wrap: anywhere;
}
.ai-thinking-dots {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  background: rgba(var(--v-theme-primary), 0.12);
  span {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: rgb(var(--v-theme-primary));
    animation: ai-thinking-pulse 1s ease-in-out infinite;
    &:nth-child(2) { animation-delay: 120ms; }
    &:nth-child(3) { animation-delay: 240ms; }
  }
}
@keyframes ai-thinking-pulse {
  0%, 60%, 100% { opacity: 0.35; transform: translateY(0); }
  30% { opacity: 1; transform: translateY(-3px); }
}
.ai-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 92px;
  overflow-y: auto;
}
.ai-suggestion {
  height: auto;
  min-height: 28px;
  padding-block: 4px;
  white-space: normal;
  :deep(.v-chip__content) {
    white-space: normal;
    overflow-wrap: anywhere;
  }
}
@media (max-height: 540px) {
  .ptpp-ai-panel__composer {
    padding: 8px 12px;
  }
  .ptpp-ai-panel__composer :deep(.v-field) {
    margin-top: 6px !important;
  }
}
</style>
