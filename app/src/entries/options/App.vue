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

const { current: currentVuetifyLocal } = useVuetifyLocal();
const { locale: currentVueI18nLocal } = useI18n({ useScope: "global" });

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
