import { createApp } from "vue";
import App from "./App.vue";

// Vue Plugins
import { vuetifyInstance as vuetify } from "./plugins/vuetify";
import { piniaInstance as pinia } from "./plugins/pinia";
import { routerInstance as router } from "./plugins/router";
import { i18nInstance as i18n } from "./plugins/i18n";
import VueKonva from "vue-konva";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import {
  createChromeSearchRuntimeSessionStorage,
  restoreSearchRuntimeSession,
} from "@/shared/searchRuntimeSession.ts";

async function restoreSearchForThisTab() {
  const storage = createChromeSearchRuntimeSessionStorage();
  if (!storage || !chrome.tabs?.getCurrent) return;
  try {
    const tab = await chrome.tabs.getCurrent();
    if (typeof tab?.id !== "number") return;
    const params = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
    const hasOneTimeSearchHandoff = ["search", "plan", "flush", "snapshot", "mcpPresentation"].some((key) =>
      params.has(key),
    );
    await restoreSearchRuntimeSession(useRuntimeStore(pinia), storage, tab.id, {
      allowRestore: !hasOneTimeSearchHandoff,
    });
  } catch {
    // Search restoration is best-effort and must never block opening PTPP.
  }
}

await restoreSearchForThisTab();
createApp(App).use(pinia).use(i18n).use(router).use(vuetify).use(VueKonva, { prefix: "Vk" }).mount("#app");
