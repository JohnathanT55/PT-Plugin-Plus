<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { useMetadataStore } from "@/options/stores/metadata.ts";
import { useConfigStore } from "@/options/stores/config.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { formatDate } from "@/options/utils.ts";
import { sendMessage } from "@/messages.ts";
import NavButton from "@/options/components/NavButton.vue";
import { signInCalendarDay, type ISiteSignInHistoryEntry, type ISiteSignInResult } from "@/shared/siteSignIn.ts";

const { t } = useI18n();
const metadataStore = useMetadataStore();
const configStore = useConfigStore();
const runtimeStore = useRuntimeStore();
const open = ref(false);
const tab = ref("history");
const loading = ref(false);
const signInBusy = reactive(new Set<string>());
const showDisabledSites = ref(false);
const siteItems = ref<Array<{ id: string; name: string; supported: boolean; generic: boolean; manual: boolean; ocr: boolean }>>([]);
const historySiteItems = computed(() =>
  siteItems.value.filter((item) => metadataStore.sites[item.id]?.signInEnabled === true),
);
const settingsSiteItems = computed(() => (showDisabledSites.value ? siteItems.value : historySiteItems.value));

function updateOcrEndpoint(value: string | null) {
  configStore.signIn.ocrEndpoint = value ?? "";
  // The clear button does not necessarily emit a native change event.
  if (!value) void configStore.$save();
}

async function loadSites() {
  loading.value = true;
  try {
    siteItems.value = await Promise.all(
      metadataStore.getAddedSiteIds.map(async (id) => {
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

function recentHistory(siteId: string): Array<ISiteSignInHistoryEntry & { label: string }> {
  const history = metadataStore.siteSignIns[siteId]?.history ?? [];
  const byDate = new Map(history.map((entry) => [entry.date, entry]));
  const days: Array<ISiteSignInHistoryEntry & { label: string }> = [];
  const now = new Date();
  for (let offset = 6; offset >= 0; offset -= 1) {
    const date = new Date(now);
    date.setDate(now.getDate() - offset);
    const key = signInCalendarDay(date.getTime());
    const entry = byDate.get(key);
    days.push(
      entry
        ? { ...entry, label: key.slice(5) }
        : { date: key, status: "idle", label: key.slice(5) },
    );
  }
  return days;
}

watch(open, (value) => {
  if (value) void loadSites();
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
            <v-list v-else-if="historySiteItems.length" class="site-signin-list site-signin-history-list" lines="two">
              <v-list-item v-for="item in historySiteItems" :key="item.id" class="site-signin-history-item">
                <div class="site-signin-history-content">
                  <div class="site-signin-site-name">{{ item.name }}</div>
                  <div class="site-signin-last-attempt">
                    <template v-if="metadataStore.siteSignIns[item.id]?.lastAttemptAt">
                    {{ t("MyData.index.siteSignInLastAttempt") }}
                    {{ formatDate(metadataStore.siteSignIns[item.id].lastAttemptAt ?? 0) }}
                    </template>
                    <template v-else>{{ t("SetBase.userInfo.siteSignInNever") }}</template>
                  </div>
                  <div v-if="metadataStore.siteSignIns[item.id]?.error" class="site-signin-error text-warning">
                    {{ metadataStore.siteSignIns[item.id].error }}
                  </div>
                  <div
                    v-else-if="metadataStore.siteSignIns[item.id]?.evidence"
                    class="site-signin-last-attempt text-medium-emphasis"
                  >
                    {{ metadataStore.siteSignIns[item.id].evidence }}
                  </div>
                  <div class="site-signin-days" :aria-label="t('MyData.index.siteSignInDailyHistory')">
                    <v-chip
                      v-for="entry in recentHistory(item.id)"
                      :key="entry.date"
                      class="site-signin-day-chip"
                      :color="statusColor(entry.status)"
                      :title="`${entry.date} · ${statusLabel(entry.status)}${entry.error ? ` · ${entry.error}` : ''}`"
                      size="x-small"
                      variant="tonal"
                    >
                      {{ entry.label }}
                    </v-chip>
                  </div>
                </div>
                <template #append>
                  <v-chip
                    v-if="metadataStore.siteSignIns[item.id]?.status"
                    class="mr-2"
                    :color="statusColor(metadataStore.siteSignIns[item.id]?.status)"
                    size="small"
                    variant="tonal"
                  >
                    {{ statusLabel(metadataStore.siteSignIns[item.id]?.status) }}
                  </v-chip>
                  <v-btn
                    v-if="item.supported"
                    :disabled="!metadataStore.sites[item.id].signInEnabled || signInBusy.has(item.id)"
                    :loading="signInBusy.has(item.id)"
                    icon="mdi-calendar-check"
                    size="small"
                    variant="text"
                    :title="t('SetBase.userInfo.siteSignInNow')"
                    @click="runSiteSignIn(item.id)"
                  />
                  <v-btn
                    icon="mdi-open-in-new"
                    size="small"
                    variant="text"
                    :title="t('SetBase.userInfo.siteSignInOpenSite')"
                    @click="openSite(item.id)"
                  />
                </template>
              </v-list-item>
            </v-list>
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
  /* Keep the dialog to roughly seven compact rows; the remaining enabled
   * sites stay reachable through this local scrollbar instead of stretching
   * the whole modal. */
  max-height: min(50vh, 460px);
  overflow-y: auto;
  padding-block: 0;
}

.site-signin-list :deep(.v-list-item) {
  min-height: 0;
  padding-block: 6px;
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
}

.site-signin-last-attempt,
.site-signin-error {
  line-height: 1.25rem;
  overflow-wrap: anywhere;
  white-space: normal;
}

.site-signin-days {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
  max-width: 100%;
}

.site-signin-day-chip {
  margin: 0;
}

.site-signin-settings-list :deep(.v-list-item) {
  min-height: 0;
  padding-block: 4px;
}

.site-signin-settings-list {
  max-height: min(44vh, 390px);
}
</style>
