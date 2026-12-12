<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { useMetadataStore } from "@/options/stores/metadata.ts";
import { useConfigStore } from "@/options/stores/config.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { formatDate } from "@/options/utils.ts";
import { sendMessage } from "@/messages.ts";
import NavButton from "@/options/components/NavButton.vue";
import {
  signInCalendarDay,
  signInFailureCategory,
  signInHistoryWindow,
  signInRecordHistory,
  summarizeSignInDay,
  type ISiteSignInHistoryEntry,
  type ISiteSignInRecord,
  type ISiteSignInResult,
} from "@/shared/siteSignIn.ts";

const { t } = useI18n();
const metadataStore = useMetadataStore();
const configStore = useConfigStore();
const runtimeStore = useRuntimeStore();
const open = ref(false);
const tab = ref("history");
const loading = ref(false);
const signInBusy = reactive(new Set<string>());
const showDisabledSites = ref(false);
const historyDayOptions = [7, 14, 30];
const historyDays = ref(7);
const calendarNow = ref(Date.now());
const selectedDay = ref<{ siteId: string; date: string }>();
const siteItems = ref<Array<{ id: string; name: string; supported: boolean; generic: boolean; manual: boolean; ocr: boolean }>>([]);
const enabledSites = computed(() =>
  siteItems.value.filter((item) => metadataStore.sites[item.id]?.signInEnabled === true),
);
const settingsSiteItems = computed(() => (showDisabledSites.value ? siteItems.value : enabledSites.value));
const today = computed(() =>
  summarizeSignInDay(enabledSites.value.map(({ id }) => metadataStore.siteSignIns[id]), calendarNow.value),
);
const todayDetails = computed(() =>
  (["needsManual", "notLoggedIn", "failed", "idle"] as const).filter((status) => today.value[status] > 0),
);
const historyDates = computed(() => {
  const day = new Date(calendarNow.value);
  day.setHours(12, 0, 0, 0);
  day.setDate(day.getDate() - historyDays.value + 1);
  return Array.from({ length: historyDays.value }, () => {
    const date = signInCalendarDay(day.getTime());
    day.setDate(day.getDate() + 1);
    return date;
  });
});
const historySiteItems = computed(() =>
  enabledSites.value.map((site) => {
    const record = metadataStore.siteSignIns[site.id];
    const days = recentHistory(record);
    return {
      ...site,
      record,
      days,
      todayStatus: days[days.length - 1]?.status,
      category: signInFailureCategory(record?.status, record?.error),
      selected: selectedDay.value?.siteId === site.id ? days.find((day) => day.date === selectedDay.value?.date) : undefined,
    };
  }),
);

function updateOcrEndpoint(value: string | null) {
  configStore.signIn.ocrEndpoint = value ?? "";
  // The clear button does not necessarily emit a native change event.
  if (!value) void configStore.$save();
}

async function loadSites() {
  loading.value = true;
  try {
    siteItems.value = await Promise.all(
      [...new Set(metadataStore.getAddedSiteIds)].map(async (id) => {
        const config = await metadataStore.getSiteUserConfig(id, true);
        if (!metadataStore.sites[id]) metadataStore.sites[id] = config;
        else Object.assign(metadataStore.sites[id], config);
        const site = await metadataStore.getSiteMetadata(id);
        return {
          id,
          name: await metadataStore.getSiteName(id),
          supported: Boolean(site.signIn?.enabled),
          generic: site.signIn?.source === "generic",
          manual: Boolean(site.signIn?.manualOnUnmatched),
          ocr: id === "hdsky",
        };
      }),
    );
  } finally {
    loading.value = false;
  }
}

async function runSiteSignIn(siteId: string) {
  if (signInBusy.has(siteId)) return;
  signInBusy.add(siteId);
  try {
    // A manual retry is an explicit user action.  It must not be hidden by a
    // previous failed CAPTCHA's cooldown; scheduled/background runs still
    // use the guarded default path.
    const result = (await sendMessage("executePtpCommand", {
      command: "signin.run",
      input: { siteId, force: true },
      source: "ui",
    })) as ISiteSignInResult;
    metadataStore.siteSignIns[siteId] = result;
    await metadataStore.$save();
    const ok = result.status === "success" || result.status === "alreadySigned";
    runtimeStore.showSnakebar(result.error ?? t(`SetBase.userInfo.siteSignInStatuses.${result.status}`), {
      color: ok ? "success" : "warning",
    });
  } catch {
    runtimeStore.showSnakebar(t("SetBase.userInfo.siteSignInStatuses.failed"), { color: "warning" });
  } finally {
    signInBusy.delete(siteId);
  }
}

async function openSite(siteId: string) {
  const url = await metadataStore.getSiteUrl(siteId);
  if (/^https?:\/\//i.test(url)) await sendMessage("openSiteTabs", [url]);
}

function statusLabel(status: string | undefined) {
  return status ? t(`SetBase.userInfo.siteSignInStatuses.${status}`) : t("SetBase.userInfo.siteSignInNever");
}

function statusColor(status: string | undefined) {
  if (status === "success" || status === "alreadySigned") return "success";
  if (status === "failed" || status === "notLoggedIn") return "error";
  if (status === "needsManual") return "warning";
  return undefined;
}

function recentHistory(record: ISiteSignInRecord | undefined) {
  const history = signInHistoryWindow(signInRecordHistory(record), historyDays.value, calendarNow.value);
  const byDate = new Map(history.map((entry) => [entry.date, entry]));
  return historyDates.value.map((date) => {
    const entry: ISiteSignInHistoryEntry = byDate.get(date) ?? { date, status: "idle" };
    const detail = [date, statusLabel(entry.status), entry.evidence, entry.error].filter(Boolean).join(" · ");
    return { date, status: entry.status, detail };
  });
}

watch(historyDays, () => {
  selectedDay.value = undefined;
});
watch(open, (value, _, onCleanup) => {
  if (!value) return;
  selectedDay.value = undefined;
  void loadSites();

  // Refresh at local midnight, including after sleep or a suspended extension tab.
  let timer: number;
  function refreshCalendar() {
    window.clearTimeout(timer);
    calendarNow.value = Date.now();
    const midnight = new Date(calendarNow.value);
    midnight.setHours(24, 0, 0, 0);
    timer = window.setTimeout(refreshCalendar, midnight.getTime() - calendarNow.value);
  }
  refreshCalendar();
  document.addEventListener("visibilitychange", refreshCalendar);
  onCleanup(() => {
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", refreshCalendar);
  });
});
onMounted(() => void loadSites());
</script>

<template>
  <NavButton
    color="teal"
    icon="mdi-calendar-check-outline"
    :text="t('MyData.index.siteSignIn')"
    :title="t('MyData.index.siteSignInHint')"
    @click="open = true"
  />
  <v-dialog v-model="open" max-width="780" width="calc(100% - 32px)">
    <v-card>
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2" icon="mdi-calendar-check-outline" />
        {{ t("SetBase.userInfo.siteSignIn") }}
        <v-spacer />
        <v-btn
          icon="mdi-close"
          variant="text"
          :aria-label="t('common.dialog.close')"
          :title="t('common.dialog.close')"
          @click="open = false"
        />
      </v-card-title>
      <v-card-text>
        <v-tabs v-model="tab" color="primary" density="compact">
          <v-tab value="history">{{ t("MyData.index.siteSignInHistory") }}</v-tab>
          <v-tab value="settings">{{ t("MyData.index.siteSignInSettings") }}</v-tab>
        </v-tabs>
        <v-divider class="mb-4" />
        <v-window v-model="tab">
          <v-window-item value="history">
            <v-alert class="mb-3" density="compact" type="info" variant="tonal">
              {{ t("SetBase.userInfo.siteSignInHint") }}
            </v-alert>
            <v-progress-linear v-if="loading" color="primary" indeterminate />
            <div v-else-if="historySiteItems.length">
              <div class="site-signin-toolbar">
                <div role="status" aria-atomic="true">
                  <strong>
                    {{ t("MyData.index.siteSignInToday", { count: today.success + today.alreadySigned, total: today.total }) }}
                  </strong>
                  <div v-if="todayDetails.length" class="site-signin-counts text-body-2">
                    <span v-for="status in todayDetails" :key="status">
                      {{ statusLabel(status) }} {{ today[status] }}
                    </span>
                  </div>
                </div>
                <v-btn-toggle
                  v-model="historyDays"
                  mandatory
                  divided
                  density="compact"
                  variant="outlined"
                  color="primary"
                  role="group"
                  :aria-label="t('MyData.index.siteSignInHistoryRange')"
                >
                  <v-btn
                    v-for="days in historyDayOptions"
                    :key="days"
                    :value="days"
                    :aria-pressed="historyDays === days"
                    class="text-none px-2"
                    size="small"
                  >
                    {{ t("MyData.index.siteSignInDayCount", { days }) }}
                  </v-btn>
                </v-btn-toggle>
              </div>
              <v-list class="site-signin-list site-signin-history-list" lines="two">
                <v-list-item v-for="item in historySiteItems" :key="item.id" class="site-signin-history-item">
                  <div class="site-signin-history-content">
                    <div class="site-signin-heading">
                      <strong class="site-signin-site-name">{{ item.name }}</strong>
                      <v-chip :color="statusColor(item.todayStatus)" size="small" variant="tonal">
                        {{ statusLabel(item.todayStatus) }}
                      </v-chip>
                      <div class="site-signin-actions">
                        <v-btn
                          v-if="item.supported"
                          :disabled="!metadataStore.sites[item.id].signInEnabled || signInBusy.has(item.id)"
                          :loading="signInBusy.has(item.id)"
                          icon="mdi-calendar-check"
                          size="small"
                          variant="text"
                          :title="t('SetBase.userInfo.siteSignInNow')"
                          :aria-label="item.name + ' · ' + t('SetBase.userInfo.siteSignInNow')"
                          @click="runSiteSignIn(item.id)"
                        />
                        <v-btn
                          icon="mdi-open-in-new"
                          size="small"
                          variant="text"
                          :title="t('SetBase.userInfo.siteSignInOpenSite')"
                          :aria-label="item.name + ' · ' + t('SetBase.userInfo.siteSignInOpenSite')"
                          @click="openSite(item.id)"
                        />
                      </div>
                    </div>
                    <div class="site-signin-last-attempt">
                      <template v-if="item.record?.lastAttemptAt">
                        {{ t("MyData.index.siteSignInLastAttempt") }}
                        {{ formatDate(item.record.lastAttemptAt) }}
                      </template>
                      <template v-else>{{ t("SetBase.userInfo.siteSignInNever") }}</template>
                    </div>
                    <div v-if="item.category || item.record?.error" class="site-signin-error">
                      <v-chip v-if="item.category" class="mr-1" color="warning" size="small" variant="tonal">
                        {{ t(`MyData.index.siteSignInFailure.${item.category}`) }}
                      </v-chip>
                      {{ item.record?.error }}
                    </div>
                    <div v-else-if="item.record?.evidence" class="site-signin-last-attempt text-medium-emphasis">
                      {{ item.record.evidence }}
                    </div>
                    <div
                      class="site-signin-days"
                      :class="{ 'site-signin-month': historyDays === 30 }"
                      role="group"
                      :aria-label="t('MyData.index.siteSignInDailyHistory', { site: item.name, days: historyDays })"
                    >
                      <v-chip
                        v-for="entry in item.days"
                        :key="entry.date"
                        class="site-signin-day-chip"
                        tag="button"
                        type="button"
                        :color="statusColor(entry.status)"
                        :title="entry.detail"
                        :aria-label="entry.detail"
                        :aria-pressed="item.selected?.date === entry.date"
                        size="x-small"
                        variant="tonal"
                        @click="selectedDay = item.selected?.date === entry.date ? undefined : { siteId: item.id, date: entry.date }"
                      >
                        {{ entry.date.slice(5) }}
                      </v-chip>
                    </div>
                    <div v-if="item.selected" class="site-signin-last-attempt text-body-2" role="status">
                      {{ item.selected.detail }}
                    </div>
                  </div>
                </v-list-item>
              </v-list>
            </div>
            <v-alert v-else density="compact" type="info" variant="tonal">
              {{ t("MyData.index.siteSignInNoEnabledSites") }}
            </v-alert>
          </v-window-item>
          <v-window-item value="settings">
            <v-switch
              v-model="configStore.signIn.enabled"
              color="success"
              hide-details
              :label="t('SetBase.userInfo.siteSignInEnabled')"
              @update:model-value="configStore.$save()"
            />
            <v-switch
              v-if="configStore.signIn.enabled"
              v-model="configStore.signIn.paused"
              color="warning"
              hide-details
              :label="t('SetBase.userInfo.siteSignInPaused')"
              @update:model-value="configStore.$save()"
            />
            <v-text-field
              v-if="configStore.signIn.enabled"
              :model-value="configStore.signIn.dailyTime"
              class="mt-3"
              :hint="t('SetBase.userInfo.siteSignInDailyTimeHint')"
              :label="t('SetBase.userInfo.siteSignInDailyTime')"
              max-width="260"
              persistent-hint
              readonly
            >
              <v-menu :close-on-content-click="false" activator="parent" min-width="0">
                <v-time-picker
                  v-model="configStore.signIn.dailyTime"
                  format="24hr"
                  @update:model-value="configStore.$save()"
                ></v-time-picker>
              </v-menu>
            </v-text-field>
            <v-text-field
              v-if="configStore.signIn.enabled"
              :model-value="configStore.signIn.ocrEndpoint"
              @update:model-value="updateOcrEndpoint"
              class="mt-3"
              clearable
              :hint="t('SetBase.userInfo.siteSignInOcrHint')"
              :label="t('SetBase.userInfo.siteSignInOcrEndpoint')"
              persistent-hint
              @change="configStore.$save()"
            />
            <v-divider class="my-3" />
            <v-switch
              v-model="showDisabledSites"
              class="mb-2"
              color="primary"
              density="compact"
              hide-details
              :label="t('MyData.index.siteSignInShowDisabled')"
            />
            <v-list v-if="settingsSiteItems.length" class="site-signin-list site-signin-settings-list" lines="two">
              <v-list-item v-for="item in settingsSiteItems" :key="item.id" :title="item.name">
                <template #subtitle>
                  {{ !item.supported ? t("SetBase.userInfo.siteSignInManualOnly") : item.ocr ? t("SetBase.userInfo.siteSignInCaptchaOcr") : item.manual ? t("SetBase.userInfo.siteSignInCaptcha") : item.generic ? t("SetBase.userInfo.siteSignInGeneric") : t("SetBase.userInfo.siteSignInSupported") }}
                </template>
                <template #prepend>
                  <v-switch
                    v-model="metadataStore.sites[item.id].signInEnabled"
                    class="mr-3"
                    color="success"
                    density="compact"
                    hide-details
                    :aria-label="item.name"
                    :disabled="!item.supported"
                    @update:model-value="metadataStore.$save()"
                  />
                </template>
              </v-list-item>
            </v-list>
            <v-alert v-else density="compact" type="info" variant="tonal">
              {{ t("MyData.index.siteSignInNoEnabledSites") }}
            </v-alert>
          </v-window-item>
        </v-window>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.site-signin-list {
  max-height: min(50vh, 460px);
  overflow-y: auto;
  padding-block: 0;
}

.site-signin-toolbar,
.site-signin-counts,
.site-signin-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
}

.site-signin-toolbar {
  justify-content: space-between;
  margin-bottom: 8px;
}

.site-signin-actions {
  display: flex;
  margin-inline-start: auto;
}

.site-signin-list :deep(.v-list-item) {
  min-height: 0;
  padding-block: 6px;
}

.site-signin-history-item + .site-signin-history-item {
  border-top: thin solid rgba(var(--v-border-color), var(--v-border-opacity));
}

.site-signin-history-item :deep(.v-list-item__content),
.site-signin-history-content {
  align-self: stretch;
  min-width: 0;
}

.site-signin-history-content {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
  padding-block: 4px;
}

.site-signin-site-name {
  font-size: 1rem;
  line-height: 1.5rem;
  overflow-wrap: anywhere;
}

.site-signin-last-attempt,
.site-signin-error {
  line-height: 1.25rem;
  overflow-wrap: anywhere;
  white-space: normal;
}

.site-signin-days {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 4px;
  margin-top: 4px;
  max-width: 30rem;
}

.site-signin-month {
  grid-template-columns: repeat(10, minmax(0, 1fr));
  max-width: 100%;
}

.site-signin-days .site-signin-day-chip {
  justify-content: center;
  min-height: 26px;
  margin: 0;
  padding-inline: 2px;
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
}

.site-signin-day-chip[aria-pressed="true"],
.site-signin-day-chip:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -2px;
}

@media (max-width: 680px) {
  .site-signin-history-list :deep(.v-list-item) {
    padding-inline: 2px;
  }

  .site-signin-days {
    grid-template-columns: repeat(auto-fit, minmax(3.25rem, 1fr));
  }
}

.site-signin-settings-list :deep(.v-list-item) {
  min-height: 0;
  padding-block: 4px;
}

.site-signin-settings-list {
  max-height: min(44vh, 390px);
}
</style>
