<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useLocale as useVuetifyLocal } from "vuetify";
import { useRoute } from "vue-router";

import { useConfigStore } from "@/options/stores/config.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { vuetifyLangMap } from "@/options/plugins/vuetify.ts";

import Navigation from "./views/Layout/Navigation.vue";
import Topbar from "./views/Layout/Topbar.vue";
import ReleaseNoteDialog from "./views/Layout/ReleaseNoteDialog.vue";
import AiAssistantFab from "./components/AiAssistantFab.vue";
import { clearMcpPageState, setMcpPageState } from "./utils/aiContext.ts";
import type { TMcpPageName } from "@/shared/mcpBridge.ts";
import { sendMessage } from "@/messages.ts";
import { reloadForInstalledBuild } from "@/shared/runtimeUpdate.ts";

const { current: currentVuetifyLocal } = useVuetifyLocal();
const { locale: currentVueI18nLocal, t } = useI18n({ useScope: "global" });

const configStore = useConfigStore();
const runtimeStore = useRuntimeStore();
const route = useRoute();

const routePageNames: Record<string, TMcpPageName> = {
  SearchEntity: "search",
  MyData: "my-data",
  SearchResultSnapshot: "snapshot",
  DownloadHistory: "download-history",
  MyCollection: "collection",
  KeepUploadTask: "reseed",
  MyClient: "downloaders",
  SetDownloader: "settings-downloader",
  SetBase: "settings-base",
  SetBaseGeneral: "settings-base",
  SetBaseToolbar: "settings-base",
  SetBaseBrowserIntegration: "settings-base",
  SetBaseUserData: "settings-base",
  SetBaseSearch: "settings-base",
  SetBaseMovieInformation: "settings-base",
  SetBaseAiAssistant: "settings-base",
  SetBaseDownload: "settings-base",
  SetBaseAdvanced: "settings-base",
  SetSite: "settings-site",
  SetDownloadPaths: "settings-download-paths",
  SetSearchSolution: "settings-search-solution",
  SetBackup: "settings-backup",
  TechnologyStack: "about",
  SpecialThank: "about",
  Logger: "about",
  UserDataTimeline: "timeline",
  UserDataStatistic: "statistic",
  ContextMenuLinkPush: "link-push",
};

let publishedPage: TMcpPageName | undefined;
// Table and AI pages publish a complete snapshot from their own components.
// A second route-only publisher would wipe their state on same-page navigation.
const routeOnlyPages = new Set<TMcpPageName>(["settings-base", "about", "timeline", "statistic", "link-push"]);
watch(
  () => [String(route.name ?? ""), route.path] as const,
  ([name, path]) => {
    const mapped = routePageNames[name];
    const page = routeOnlyPages.has(mapped) ? mapped : undefined;
    if (publishedPage && publishedPage !== page) clearMcpPageState(publishedPage);
    publishedPage = page;
    if (page) {
      // SetBase is a family of direct-edit settings pages rather than a
      // dialog-driven table. Publish only the allow-listed route name as a
      // form identity; never include form values or query data.
      const formId = page === "settings-base" ? `settings-base:${name}` : undefined;
      setMcpPageState(page, { route: path, visible: true, ...(formId ? { formId } : {}) });
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (publishedPage) clearMcpPageState(publishedPage);
});

watch(
  () => configStore.lang,
  (newLang) => {
    currentVueI18nLocal.value = newLang; // 修改 vue-i18n 的语言
    currentVuetifyLocal.value = vuetifyLangMap[newLang]; // 修改 vuetify 的语言
  },
  { immediate: true },
);

const showReleaseNoteDialog = ref<boolean>(false);
let externalLinkObserver: MutationObserver | undefined;

function secureBlankLinks(root: ParentNode = document) {
  root.querySelectorAll<HTMLAnchorElement>('a[target="_blank"]').forEach((anchor) => {
    const relTokens = new Set(anchor.rel.split(/\s+/).filter(Boolean));
    relTokens.add("noopener");
    relTokens.add("noreferrer");
    anchor.rel = [...relTokens].join(" ");
  });
}

onMounted(() => {
  secureBlankLinks();
  externalLinkObserver = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === "attributes" && mutation.target instanceof HTMLAnchorElement) {
        secureBlankLinks(mutation.target.parentNode ?? document);
      }
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLAnchorElement && node.target === "_blank")
          secureBlankLinks(node.parentNode ?? document);
        else if (node instanceof Element) secureBlankLinks(node);
      }
    }
  });
  externalLinkObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["target"],
  });
});

onBeforeUnmount(() => externalLinkObserver?.disconnect());

// This page is always loaded from the installed files. If the background still
// runs an older build (files replaced without reloading the extension), reload
// the whole extension once; the background reopens this page afterwards.
async function ensureRuntimeMatchesPage() {
  if (__BROWSER__ === "firefox") return;
  const manifest = chrome.runtime.getManifest();
  const loadedVersion = manifest.version_name ?? manifest.version;
  let runningBuildId: string | undefined;
  try {
    const result = await Promise.race([
      sendMessage("checkRuntimeBuild", {}),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3_000)),
    ]);
    if (result?.reloading) return;
    runningBuildId = result?.runningBuildId;
  } catch (error) {
    // A background from a build before this check has no handler and answers
    // "No response". Browsers may keep running such a cached background after
    // a restart even though pages load the new files, so reload once.
    if (error instanceof Error && error.message === "No response") runningBuildId = "legacy-background";
  }
  const stale = runningBuildId
    ? runningBuildId !== __BUILD_ID__
    : `v${loadedVersion}` !== __EXT_VERSION__;
  if (!stale) return;
  const reloading = await reloadForInstalledBuild(runningBuildId ?? `manifest:${loadedVersion}`, __BUILD_ID__).catch(() => false);
  if (!reloading) runtimeStore.showSnakebar(t("runtimeUpdate.manualReload"), { color: "warning", timeout: -1 });
}

onMounted(() => void ensureRuntimeMatchesPage());

// 由于App.vue是整个应用的根组件，此时 configStore 等 pinia store 可能还未初始化完成，所以需要监听 $onReady
configStore.$onReady(() => {
  if (configStore.showReleaseNoteOnVersionChange && configStore.version !== __EXT_VERSION__) {
    showReleaseNoteDialog.value = true;
  }
});
</script>

<template>
  <v-app id="ptpp" :theme="configStore.uiTheme">
    <!-- 顶部工具条 -->
    <Topbar />

    <!-- 导航栏 -->
    <Navigation />

    <v-main id="ptpp-main">
      <v-container fluid>
        <router-view v-slot="{ Component }">
          <component :is="Component" />
        </router-view>
      </v-container>
    </v-main>
    <AiAssistantFab />
  </v-app>

  <ReleaseNoteDialog v-model="showReleaseNoteDialog" />

  <v-snackbar-queue v-model="runtimeStore.uiGlobalSnakebar" closable />
</template>

<style scoped></style>
