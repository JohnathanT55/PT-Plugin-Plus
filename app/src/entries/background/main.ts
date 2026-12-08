import { onMessage, sendMessage } from "@/messages.ts";
import { initializePtppRuntimeMigration } from "@/integration/ptppMigration.ts";
import { fixAllStoredUserInfo } from "./utils/fixer.ts";

import "./utils/base.ts";
import "./utils/collection.ts";
import "./utils/cookies.ts";
import "./utils/offscreen.ts";
import "./utils/contextMenus.ts";
import "./utils/omnibox.ts";
import "./utils/alarms.ts";
import "./utils/webRequest.ts";
import "./utils/legacyBackup.ts";
import "./utils/contentBridge.ts";
import "./utils/runtimeUpdate.ts";
import { searchRuntimeSessionKey } from "@/shared/searchRuntimeSession.ts";

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(searchRuntimeSessionKey(tabId)).catch(() => undefined);
});

initializePtppRuntimeMigration()
  .then((report) => {
    // AI credentials now belong to the external MCP service. Remove the old
    // extension-local secret instead of carrying it into future backups.
    chrome.storage.local.remove("aiAssistantSecret").catch(() => undefined);
    console.info("[PTPP MV3] Runtime migration ready", {
      schemaVersion: report.schemaVersion,
      importedCounts: report.importedCounts,
      warningCount: report.warningCount,
    });
  })
  .catch((error) => console.error("[PTPP MV3] Runtime migration failed", error));

// 监听 点击图标 事件
chrome.action.onClicked.addListener(async () => {
  await sendMessage("executePtpCommand", { command: "browser.open_options", input: {}, source: "ui" });
});

chrome.runtime.onInstalled.addListener(() => {
  console.debug("[PTPP MV3] Installed!");

  // 修复存储中的坏数据
  fixAllStoredUserInfo().catch();
});

onMessage("ping", async ({ data }) => {
  console.log("ping", data);
  return data ?? "pong";
});
