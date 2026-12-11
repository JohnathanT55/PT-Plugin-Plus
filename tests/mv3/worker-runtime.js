import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const output = path.join(root, "dist-chrome");

function assert(condition, message) {
  if (!condition) throw new Error(`MV3 application smoke test failed: ${message}`);
}

function read(relativePath) {
  const absolute = path.join(output, relativePath);
  assert(fs.existsSync(absolute), `${relativePath} exists`);
  return fs.readFileSync(absolute, "utf8");
}

const manifest = JSON.parse(read("manifest.json"));
const worker = read(manifest.background.service_worker);
const contentScript = read(manifest.content_scripts[0].js[0]);
const contentScriptBytes = Buffer.byteLength(contentScript, "utf8");
const contentAppEntry = read("src/entries/content-script/app/entry.js");
const optionsHtml = read(manifest.options_ui.page);
const offscreenHtml = read("src/entries/offscreen/offscreen.html");
const offscreenModuleReference = offscreenHtml.match(/<script[^>]+src="([^"]+)"/)?.[1];
assert(offscreenModuleReference, "offscreen page references its module entry");
const offscreenModule = read(
  offscreenModuleReference.startsWith("/")
    ? offscreenModuleReference.slice(1)
    : path
        .relative(output, path.resolve(output, "src/entries/offscreen", offscreenModuleReference))
        .replaceAll("\\", "/"),
);

assert(worker.includes("openOptionsPage"), "action worker contains options-page behavior");
assert(worker.includes("onMessage"), "service worker contains message listeners");
assert(worker.includes("Runtime migration ready"), "service worker bundles the PTPP-to-PTD migration bridge");
assert(worker.includes("siteDownloadProfiles"), "service worker bundles site-specific download profiles");
assert(worker.includes("ptppMigrationKey"), "service worker bundles idempotent PTPP download-history migration");
assert(worker.includes("userHistorySites"), "service worker bundles PTPP user-history runtime migration");
assert(worker.includes("togglePtppCollection"), "service worker owns the PTPP favorites mutation handler");
assert(worker.includes("getPtppCollectionItem"), "service worker owns the PTPP favorites lookup handler");
assert(worker.includes("getPtppCollectionState"), "service worker exposes complete PTPP favorites state");
assert(worker.includes("createPtppCollectionGroup"), "service worker exposes favorite-group CRUD");
assert(worker.includes("setPtppCollectionItemGroup"), "service worker exposes favorite-group assignment");
assert(!worker.includes("com.ptd.native"), "service worker excludes the PTD-only native messaging bridge");
assert(
  !offscreenModule.includes("mutateCollection") &&
    !offscreenModule.includes("reconcileCollectionState") &&
    !offscreenModule.includes("removeCollectionItems"),
  "offscreen module does not construct the favorites repository",
);
assert(
  !offscreenModule.includes("getMediaServerSearchResult"),
  "offscreen module excludes PTD-only media-server search",
);
assert(
  !offscreenModule.includes("ptpp.settings.apply_patch") && !offscreenModule.includes("/v1/session/open"),
  "eager offscreen entry excludes lazy-loaded MCP bridge capabilities and session transport",
);
assert(
  contentScriptBytes < 20_000 && !contentScript.includes("pt-plugin-plus-mv3.css") && !contentScript.includes("vuetify"),
  `content script probe must stay thin without UI bundles (got ${contentScriptBytes} bytes)`,
);
assert(
  contentAppEntry.includes("pt-plugin-plus-mv3.css"),
  "deferred content-script UI entry loads the generated shadow-DOM stylesheet",
);
assert(optionsHtml.includes('type="module"'), "options page loads its module entry");
assert(offscreenHtml.includes('type="module"'), "offscreen page loads its module entry");

for (const html of [optionsHtml, offscreenHtml]) {
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const reference = match[1];
    if (reference.startsWith("data:") || reference.startsWith("http")) continue;
    const base = reference.startsWith("/") ? output : path.dirname(path.join(output, manifest.options_ui.page));
    const target = reference.startsWith("/") ? path.join(base, reference.slice(1)) : path.resolve(base, reference);
    assert(fs.existsSync(target), `HTML asset exists: ${reference}`);
  }
}

const requiredSourceModules = [
  "app/src/entries/options/main.ts",
  "app/src/entries/options/main.scss",
  "app/src/entries/options/views/Layout/Navigation.vue",
  "app/src/entries/options/views/Layout/Topbar.vue",
  "app/src/entries/background/main.ts",
  "app/src/entries/background/utils/collection.ts",
  "app/src/entries/background/utils/alarms.ts",
  "app/src/entries/options/views/Overview/MyCollection/Index.vue",
  "app/src/entries/options/views/Overview/MyCollection/GroupCard.vue",
  "app/src/entries/options/views/Settings/SetBackup/CleanupPreviewDialog.vue",
  "app/src/entries/options/views/Overview/SearchEntity/CollectionGroupMenu.vue",
  "app/src/entries/options/views/Overview/SearchEntity/favoriteState.ts",
  "app/src/entries/options/composables/collectionState.ts",
  "src/collection/searchContext.ts",
  "src/backup/retention.ts",
  "app/src/entries/content-script/index.ts",
  "app/src/entries/content-script/app/components/DownloadTargetMenu.vue",
  "app/src/entries/content-script/app/components/SpeedDialBtn.vue",
  "app/src/entries/content-script/app/App.vue",
  "app/src/entries/shared/toolbarPosition.ts",
  "app/src/entries/shared/clientDashboard.ts",
  "app/src/entries/options/components/DownloadTargetMenu.vue",
  "app/src/entries/options/views/Settings/SetBase/ToolbarWindow.vue",
  "app/src/entries/options/views/Settings/SetBase/BrowserIntegrationWindow.vue",
  "app/src/entries/offscreen/offscreen.ts",
  "app/src/packages/downloader/entity/qBittorrent.ts",
  "app/src/packages/downloader/entity/Transmission.ts",
];
for (const sourceModule of requiredSourceModules) {
  assert(fs.existsSync(path.join(root, sourceModule)), `imported framework module exists: ${sourceModule}`);
}

const downloadMenuSource = fs.readFileSync(
  path.join(root, "app/src/entries/content-script/app/components/DownloadTargetMenu.vue"),
  "utf8",
);
const outsidePointerSource = fs.readFileSync(path.join(root, "app/src/entries/shared/outsidePointer.ts"), "utf8");
const contentToolbarSource = fs.readFileSync(path.join(root, "app/src/entries/content-script/app/App.vue"), "utf8");
const speedDialSource = fs.readFileSync(
  path.join(root, "app/src/entries/content-script/app/components/SpeedDialBtn.vue"),
  "utf8",
);
const toolbarPositionSource = fs.readFileSync(path.join(root, "app/src/entries/shared/toolbarPosition.ts"), "utf8");
const clientDashboardSource = fs.readFileSync(path.join(root, "app/src/entries/shared/clientDashboard.ts"), "utf8");
const optionsDownloadMenuSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/components/DownloadTargetMenu.vue"),
  "utf8",
);
const contentAppSource = fs.readFileSync(path.join(root, "app/src/entries/content-script/app/App.vue"), "utf8");
const optionsRouterSource = fs.readFileSync(path.join(root, "app/src/entries/options/plugins/router.ts"), "utf8");
const toolbarSettingsSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Settings/SetBase/ToolbarWindow.vue"),
  "utf8",
);
const browserIntegrationSettingsSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Settings/SetBase/BrowserIntegrationWindow.vue"),
  "utf8",
);
const searchActionSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/SearchEntity/ActionTd.vue"),
  "utf8",
);
const advancedListSource = fs.readFileSync(
  path.join(root, "app/src/entries/content-script/app/components/AdvanceListModuleDialog.vue"),
  "utf8",
);
const downloaderDialogSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/components/SentToDownloaderDialog/Index.vue"),
  "utf8",
);
const downloadHistorySource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/DownloadHistory/Index.vue"),
  "utf8",
);
const reDownloadSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/DownloadHistory/ReDownloadSelectDialog.vue"),
  "utf8",
);
const contextLinkPushSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/ContextMenuLinkPush.vue"),
  "utf8",
);
const siteDownloadProfileEditorSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Settings/SetSite/SiteDownloadProfileEditor.vue"),
  "utf8",
);
const setDownloaderSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Settings/SetDownloader/Index.vue"),
  "utf8",
);
const optionsShellStyleSource = fs.readFileSync(path.join(root, "app/src/entries/options/main.scss"), "utf8");
const optionsNavigationSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Layout/Navigation.vue"),
  "utf8",
);
const optionsTopbarSource = fs.readFileSync(path.join(root, "app/src/entries/options/views/Layout/Topbar.vue"), "utf8");
const movieSuggestionSource = fs.readFileSync(
  path.join(root, "app/src/entries/offscreen/utils/movieSuggestions.ts"),
  "utf8",
);
const movieSuggestionSettingsSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Settings/SetBase/SearchEntityWindow.vue"),
  "utf8",
);
const collectionSource = [
  fs.readFileSync(path.join(root, "app/src/entries/options/views/Overview/MyCollection/Index.vue"), "utf8"),
  fs.readFileSync(path.join(root, "app/src/entries/options/views/Overview/MyCollection/GroupEditDialog.vue"), "utf8"),
  fs.readFileSync(path.join(root, "app/src/entries/options/views/Overview/MyCollection/ItemEditDialog.vue"), "utf8"),
].join("\n");
const collectionGroupSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/MyCollection/GroupCard.vue"),
  "utf8",
);
const collectionGroupMenuSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/SearchEntity/CollectionGroupMenu.vue"),
  "utf8",
);
const collectionWorkerSource = fs.readFileSync(
  path.join(root, "app/src/entries/background/utils/collection.ts"),
  "utf8",
);
const collectionSearchContextSource = fs.readFileSync(path.join(root, "src/collection/searchContext.ts"), "utf8");
function readModuleTree(relativeFile) {
  const absFile = path.join(root, relativeFile);
  const subDir = absFile.replace(/\.ts$/, "");
  const parts = [fs.readFileSync(absFile, "utf8")];
  if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
    for (const entry of fs.readdirSync(subDir).filter((f) => f.endsWith(".ts")).sort()) {
      parts.push(fs.readFileSync(path.join(subDir, entry), "utf8"));
    }
  }
  return parts.join("\n");
}

const backupSource = readModuleTree("app/src/entries/offscreen/utils/backup.ts");
const alarmsSource = readModuleTree("app/src/entries/background/utils/alarms.ts");
const backupRetentionSource = fs.readFileSync(path.join(root, "src/backup/retention.ts"), "utf8");
const backupCleanupDialogSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Settings/SetBackup/CleanupPreviewDialog.vue"),
  "utf8",
);
const offscreenDownloadSource = readModuleTree("app/src/entries/offscreen/utils/download.ts");
const downloadDispatchSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/components/SentToDownloaderDialog/utils.ts"),
  "utf8",
);
const snapshotSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/SearchResultSnapshot/Index.vue"),
  "utf8",
);
const searchUtilitySource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/SearchEntity/utils/search.ts"),
  "utf8",
);
const searchPageSource = [
  fs.readFileSync(path.join(root, "app/src/entries/options/views/Overview/SearchEntity/Index.vue"), "utf8"),
  fs.readFileSync(
    path.join(root, "app/src/entries/options/views/Overview/SearchEntity/utils/useSearchMcpBridge.ts"),
    "utf8",
  ),
].join("\n");
const quickFilterSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/SearchEntity/QuickFilterNotice.vue"),
  "utf8",
);
const torrentTitleSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/components/TorrentTitleTd.vue"),
  "utf8",
);
const favoriteStateSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/SearchEntity/favoriteState.ts"),
  "utf8",
);
const keepUploadTaskSource = fs.readFileSync(
  path.join(root, "app/src/entries/options/views/Overview/KeepUploadTask/Index.vue"),
  "utf8",
);
const navButtonSource = fs.readFileSync(path.join(root, "app/src/entries/options/components/NavButton.vue"), "utf8");
assert(
  optionsTopbarSource.includes('class="ptpp-nav-toggle"') &&
    optionsTopbarSource.includes('type="button"') &&
    optionsTopbarSource.includes('@click.stop="toggleNavigation"') &&
    optionsTopbarSource.includes("await configStore.$onReady()") &&
    optionsTopbarSource.includes("navigationToggleBusy"),
  "options navigation toggle waits for persisted state and handles one isolated click at a time",
);
assert(
  optionsNavigationSource.includes(':model-value="configStore.isNavBarOpen"') &&
    !optionsNavigationSource.includes('v-model="drawerOpen"'),
  "options drawer follows the persisted navigation state without an internal model write-back",
);
assert(
  optionsShellStyleSource.includes("contain: paint") &&
    optionsShellStyleSource.includes("border-radius: 50% !important") &&
    optionsShellStyleSource.includes("&:active::before"),
  "options navigation toggle paints hover, focus, and pressed feedback inside a circle",
);
assert(!downloadMenuSource.includes("<v-menu"), "download-to uses the PTPP anchored menu instead of a PTD overlay");
assert(downloadMenuSource.includes('role="menu"'), "download-to anchored menu preserves menu semantics");
assert(
  downloadMenuSource.includes("listenForOutsidePointer") &&
    outsidePointerSource.includes('ownerDocument.addEventListener("pointerdown"') &&
    outsidePointerSource.includes('shadowRoot?.addEventListener("pointerdown"'),
  "download-to menu closes across the shadow-root boundary",
);
assert(
  toolbarPositionSource.includes("TOOLBAR_DEFAULT_WIDTH = 96") &&
    contentToolbarSource.includes("TOOLBAR_DEFAULT_WIDTH") &&
    contentToolbarSource.includes("--ptpp-toolbar-width"),
  "content toolbar uses the shared 96 px geometry for styling and initial placement",
);
assert(
  speedDialSource.includes("--ptpp-toolbar-button-height") &&
    speedDialSource.includes("min-height: 44px") &&
    speedDialSource.includes("max-height: 700px"),
  "toolbar buttons provide relaxed desktop spacing and an accessible compact fallback",
);
assert(
  downloadMenuSource.includes("adjustMenuToViewport") && downloadMenuSource.includes("--ptpp-menu-shift-y"),
  "the widened toolbar keeps its anchored target menu inside the viewport",
);
assert(
  clientDashboardSource.includes('SUPPORTED_CLIENT_DOWNLOADER_TYPES = ["qBittorrent", "Transmission"]') &&
    clientDashboardSource.includes("sanitizeDownloadErrorMessage"),
  "My Downloader remains scoped to supported clients and sanitizes grouped failures",
);
assert(!optionsDownloadMenuSource.includes("<v-menu"), "options download-to uses an anchored PTPP menu");
assert(optionsDownloadMenuSource.includes('role="menu"'), "options download-to preserves menu semantics");
assert(
  siteDownloadProfileEditorSource.includes("ptpp-site-download-profile-row") &&
    !siteDownloadProfileEditorSource.includes("<v-expansion-panel"),
  "site download bindings use the always-visible PTPP row layout instead of PTD accordions",
);
for (const ptdOnlyRoute of ["MediaServerEntity", "SetMediaServer", "Debugger"]) {
  assert(!optionsRouterSource.includes(ptdOnlyRoute), `options router excludes PTD-only route: ${ptdOnlyRoute}`);
}
assert(optionsRouterSource.includes('name: "MyClient"'), "options router exposes the scoped PTPP downloader dashboard");
assert(optionsRouterSource.includes('name: "MyCollection"'), "options router exposes the PTPP favorites page");
assert(
  collectionSource.includes("ptpp-collection-groups") && collectionSource.includes("getPtppCollectionState"),
  "favorites use the PTPP group-card and full-width table layout",
);
assert(
  collectionSource.includes("visibleCollectionGroupIds") && collectionSource.includes("movie_placeholder.png"),
  "favorites hide redundant group cards and restore the PTPP cover-title row layout",
);
assert(
  collectionSource.includes("ActionTd") &&
    (collectionSource.includes('command: "collections.group_assign"') ||
      collectionSource.includes("setPtppCollectionItemGroup")),
  "favorites support downloader actions and group assignment",
);
assert(
  collectionSource.includes(':show-copy-btn="false"') &&
    collectionSource.includes(':show-default-send-btn="false"') &&
    collectionSource.includes("width: 150") &&
    collectionSource.includes('v-if="hasMovieId(item)"'),
  "favorite rows keep the archived PTPP four-action order without extra default-send or copy actions",
);
assert(
  collectionSource.includes(':row-props="collectionRowProps"') &&
    collectionSource.includes("ptpp-selected-row") &&
    collectionSource.includes("return visibleItems.value.filter") &&
    !collectionSource.includes("ptpp-collection-selection-actions"),
  "favorites retain the PTPP selected-row highlight without the PTD selected-row action strip",
);
assert(
  searchActionSource.includes("showDefaultSendBtn = true") &&
    searchActionSource.includes("showManualSendBtn = true") &&
    searchActionSource.includes("showLocalDownloadBtn = true"),
  "shared search actions keep all download controls unless a PTPP view explicitly hides one",
);
assert(
  searchActionSource.includes("CollectionGroupMenu") &&
    searchActionSource.includes("inheritCollectionSearchMovieIds") &&
    searchActionSource.includes("useCollectionRevision") &&
    searchActionSource.includes("notifyCollectionChanged") &&
    searchActionSource.includes("request === favoriteStateRequest") &&
    searchActionSource.includes("singleFavoriteState ? 'mdi-heart' : 'mdi-heart-outline'") &&
    collectionGroupMenuSource.includes("getPtppCollectionState") &&
    (collectionGroupMenuSource.includes("createPtppCollectionGroup") ||
      collectionGroupMenuSource.includes('command: "collections.group_create"')) &&
    collectionGroupMenuSource.includes('role="menu"'),
  "batch favorites restore the archived PTPP group menu and refresh every row's favorite state",
);
assert(
  collectionWorkerSource.includes("groupId ? [groupId] : []") &&
    collectionSearchContextSource.includes("tracker-provided ID always wins") &&
    collectionSearchContextSource.includes("douban(?:\\|)?"),
  "favorite additions preserve explicit group priority and inherit movie IDs from PTPP search routes",
);
assert(
  collectionSource.includes("douban ? `douban|${douban}`") &&
    collectionSource.includes("const idsChanged =") &&
    worker.includes("getSocialInformation"),
  "favorites restore archived PTPP movie enrichment and ID-based Douban search",
);
assert(
  collectionGroupSource.includes("min-width: 30px") &&
    collectionGroupSource.includes("mdi-heart-outline") &&
    !collectionGroupSource.includes("mdi-star") &&
    collectionGroupSource.includes(':show-default-send-btn="false"') &&
    collectionGroupSource.includes(':show-local-download-btn="false"'),
  "favorite-group cards expose only the archived PTPP manual-send and copy actions",
);
assert(
  backupSource.includes('backupFields.includes("collection")') &&
    backupSource.includes('restoreFields.includes("collection")'),
  "favorites participate in current local and WebDAV backup round trips",
);
assert(
  backupSource.includes("backupIdentity: identity") &&
    backupSource.includes("Uploaded backup could not be verified in the remote listing") &&
    backupSource.includes("delete server.backupVerificationKey") &&
    backupSource.includes("server.backupVerificationKey = createBackupVerificationKey()") &&
    backupSource.includes('onMessage("prepareBackupCleanup"') &&
    backupSource.includes('onMessage("resumeBackupCleanup"') &&
    backupSource.includes("activeRestorePaths"),
  "remote retention requires a verified identity and protects active restores with a durable cleanup journal",
);
assert(
  alarmsSource.includes('BACKUP_CLEANUP_TASK_PREFIX = "backup-cleanup:"') &&
    alarmsSource.includes('payload: { type: "backupCleanup"') &&
    alarmsSource.includes("restorePendingBackupCleanups") &&
    alarmsSource.includes('onMessage("executeBackupCleanup"') &&
    alarmsSource.includes("serializeBackupServerOperation"),
  "upload and cleanup are serialized per server and pending cleanup resumes after worker restart",
);
assert(
  backupRetentionSource.includes("STRICT_BACKUP_NAME") &&
    backupRetentionSource.includes("HmacSHA256") &&
    backupRetentionSource.includes('classification: "manual"') &&
    backupRetentionSource.includes('classification: "otherServer"') &&
    backupRetentionSource.includes("includeLegacyOnce") &&
    backupRetentionSource.includes("executeBackupCleanupItems"),
  "strict classification protects manual, legacy, other-stream, and unverified files before bounded deletion",
);
assert(
  backupCleanupDialogSource.includes("previewBackupCleanup") &&
    backupCleanupDialogSource.includes("includeLegacyOnce") &&
    backupCleanupDialogSource.includes("showConfirm") &&
    (backupCleanupDialogSource.includes("executeBackupCleanup") ||
      backupCleanupDialogSource.includes('command: "backups.cleanup"')) &&
    backupCleanupDialogSource.includes('item-selectable="selectable"'),
  "backup history offers a deselectable preview and a separate second confirmation",
);
assert(
  ["general", "toolbar", "browserIntegration", "userData", "search", "download", "backup"].every((tabKey) =>
    optionsRouterSource.includes(`tabKey: "${tabKey}"`),
  ),
  "general settings expose seven single-responsibility PTPP tab groups",
);
assert(
  toolbarSettingsSource.includes('v-model="configStore.contentScript.dockSide"') &&
    toolbarSettingsSource.includes("toolbarDockSides") &&
    !toolbarSettingsSource.includes("contextMenus"),
  "site-toolbar settings expose global left/right docking without mixing browser context menus",
);
assert(
  browserIntegrationSettingsSource.includes("configStore.contextMenus") &&
    !browserIntegrationSettingsSource.includes("contentScript.dockSide"),
  "browser-integration settings own context-menu controls without mixing toolbar placement",
);
assert(
  contentAppSource.includes("migrateLegacyToolbarPosition") &&
    contentAppSource.includes("measuredWidth > 0 && measuredWidth <= 200") &&
    contentAppSource.includes("firstPositive(window.visualViewport?.width") &&
    contentAppSource.includes("firstPositive(window.visualViewport?.height") &&
    contentAppSource.includes('data-dock-side="toolbarPlacement.dockSide"') &&
    downloadMenuSource.includes("ptpp-download-target-menu--dock-left") &&
    downloadMenuSource.includes("ptpp-download-target-menu--dock-right"),
  "content toolbar migrates old coordinates and expands download menus inward from either dock side",
);
assert(
  searchActionSource.includes("sendToDefaultDownloader") && searchActionSource.includes("sendTorrentAssignments"),
  "search-result default push sends resolved assignments directly",
);
assert(
  searchActionSource.includes("DownloadTargetMenu") && !searchActionSource.includes("<SentToDownloaderDialog"),
  "search-result manual push uses the PTPP anchored target menu",
);
assert(
  advancedListSource.includes("handleDefaultRemoteDownloadMulti") &&
    advancedListSource.includes("sendTorrentAssignments"),
  "advanced-list default push sends resolved assignments directly",
);
assert(
  advancedListSource.includes("DownloadTargetMenu") && !advancedListSource.includes("<SentToDownloaderDialog"),
  "advanced-list manual push uses the PTPP anchored target menu",
);
assert(
  contentAppSource.includes("DownloadTargetMenu") && !contentAppSource.includes("<SentToDownloaderDialog"),
  "content-script drag fallback uses the PTPP target menu instead of the PTD dialog",
);
assert(
  reDownloadSource.includes("DownloadTargetMenu") && !reDownloadSource.includes("<SentToDownloaderDialog"),
  "download-history manual resend uses the PTPP target menu",
);
assert(
  contextLinkPushSource.includes("DownloadTargetMenu") && !contextLinkPushSource.includes("<SentToDownloaderDialog"),
  "context-menu link push uses the PTPP target menu",
);
assert(
  !searchActionSource.includes("is-default-send") &&
    !advancedListSource.includes("isDefaultSend") &&
    !downloaderDialogSource.includes("isDefaultSend"),
  "default push no longer mounts the PTD centered downloader dialog",
);
assert(
  downloadHistorySource.includes("safeDownloadDetail") &&
    downloadHistorySource.includes('errorMessage: history.errorMessage || ""') &&
    !downloadHistorySource.includes("JSON.stringify(downloadDetail, null, 2)") &&
    offscreenDownloadSource.includes("sanitizeDownloadErrorMessage") &&
    offscreenDownloadSource.includes(
      "errorMessage: errorMessage ? sanitizeDownloadErrorMessage(errorMessage) : undefined",
    ),
  "download-history details never render raw request URLs, headers, or credentials",
);
assert(
  setDownloaderSource.includes("deleteAffectedSiteNames") &&
    setDownloaderSource.includes("SetDownloader.index.deleteAffectedSites"),
  "deleting a downloader warns about site bindings before the confirmed cascade",
);
assert(
  alarmsSource.includes("pendingOneShotTasks") &&
    alarmsSource.includes("durableTasks.restore()") &&
    alarmsSource.includes("chrome.alarms.onAlarm.addListener") &&
    alarmsSource.includes("Date.now() + Math.max(0, data.leftInterval)") &&
    alarmsSource.includes("data.downloadId > 0 ? String(data.downloadId) : crypto.randomUUID()") &&
    !alarmsSource.includes("await sleep(data.leftInterval)") &&
    !alarmsSource.includes("Date.now() + 1000 * 30"),
  "delayed downloads use exact, persisted alarms that can be restored after worker eviction",
);
assert(
  offscreenDownloadSource.includes('await sendMessage("reDownloadTorrent"'),
  "a delayed download does not return before its durable task has been persisted",
);
assert(
  offscreenDownloadSource.includes("downloadFailedFailedRetryCount") &&
    offscreenDownloadSource.includes("retryIndex: retryIndex + 1") &&
    alarmsSource.includes('onMessage("queueDownloadBatch"') &&
    alarmsSource.includes("downloadBatchResults") &&
    alarmsSource.includes("showDownloadBatchNotification") &&
    alarmsSource.includes("requireInteraction: true") &&
    alarmsSource.includes("sanitizeDownloadErrorMessage(error)") &&
    alarmsSource.includes('existingHistory?.downloadStatus === "completed"'),
  "failed retries and background batches survive worker eviction and avoid replaying completed history",
);
assert(
  (downloadDispatchSource.includes("executeSerialBatch") ||
    downloadDispatchSource.includes('command: "downloads.submit"')) &&
    downloadDispatchSource.includes("batchDownloadInterval") &&
    downloadDispatchSource.includes("shouldConfirmBatchSize") &&
    (downloadDispatchSource.includes('sendMessage("queueDownloadBatch"') ||
      downloadDispatchSource.includes('sendMessage("executePtpCommand"')),
  "all download entry points share foreground serial, background, interval and size-confirmation policy",
);
assert(
  searchActionSource.includes("dispatchDownloadOptions") &&
    (keepUploadTaskSource.includes("dispatchDownloadOptions") ||
      (keepUploadTaskSource.includes('command: "reseed.send"') &&
        keepUploadTaskSource.includes('sendMessage("executePtpCommand"'))),
  "local search downloads and keep-upload batches use the shared PTPP execution policy",
);
assert(
  (downloadHistorySource.includes('sendMessage("clearDownloadHistory"') ||
    downloadHistorySource.includes('command: "download_history.clear"')) &&
    downloadHistorySource.includes("clearAllDownloadHistory") &&
    snapshotSource.includes("clearAllSearchSnapshots") &&
    snapshotSource.includes("clearSearchSnapshotData"),
  "download history and search snapshots expose clear-all actions backed by their storage handlers",
);
assert(
  searchUtilitySource.includes("clearTableFilterFn()") &&
    searchUtilitySource.includes("beginSearchRun()") &&
    searchUtilitySource.includes("searchRunGuard.isCurrent(runId)") &&
    searchPageSource.includes("isCurrentSearchRun(snapshotRunId)"),
  "a new search clears prior result filters and stale in-flight searches cannot append into it",
);
assert(
  snapshotSource.includes('@all-delete="handleSnapshotsDeleted"') &&
    snapshotSource.includes("tableSelected.value.filter((id) => !deletedIds.has(id))"),
  "snapshot deletion immediately removes stale selected IDs",
);
assert(
  downloadHistorySource.includes('@all-delete="handleDownloadHistoryDeleted"') &&
    downloadHistorySource.includes("tableSelected.value.filter((id) => !deletedIds.has(id))"),
  "download-history deletion immediately removes stale selected IDs",
);
assert(
  navButtonSource.includes("max-height: 36px !important") &&
    navButtonSource.includes(".nav-button-full.v-btn--variant-elevated") &&
    navButtonSource.includes("position: relative !important") &&
    !navButtonSource.includes("position: static !important") &&
    navButtonSource.includes("transform: none !important") &&
    optionsShellStyleSource.includes("column-gap: 8px") &&
    optionsShellStyleSource.includes("max-height: 36px !important"),
  "page toolbar buttons keep one geometry while their overlays stay bounded to each button",
);
assert(
  keepUploadTaskSource.includes('icon="mdi-help-circle"') && !keepUploadTaskSource.includes('icon="mdi-help"'),
  "keep-upload help uses the same circled icon as the favorites page",
);
assert(
  searchPageSource.includes(':items-per-page-options="[10, 25, 50]"') &&
    searchPageSource.includes("selectedTorrentIds.value.has(item.uniqueId)") &&
    !torrentTitleSource.includes("useElementSize") &&
    favoriteStateSource.includes('sendMessage("getPtppCollectionState", undefined)') &&
    quickFilterSource.includes("const resultCounts = computed") &&
    !quickFilterSource.includes("searchResult.filter"),
  "large search pages cap row count and avoid repeated result scans, resize observers, and favorite-state requests",
);
assert(
  optionsTopbarSource.includes('sendMessage("queryMovieSuggestions"') &&
    optionsTopbarSource.includes('sendMessage("getMovieSuggestionDetails"') &&
    optionsTopbarSource.includes("movieSuggestionSearchMode") &&
    optionsTopbarSource.includes("startSearchEntity"),
  "the existing PTPP topbar adds selectable movie candidates without replacing its search route",
);
assert(
  movieSuggestionSource.includes("suggestionCache") &&
    movieSuggestionSource.includes("suggestionRequests") &&
    movieSuggestionSource.includes("direct torrent search remains available") &&
    movieSuggestionSource.includes("getSocialInformation"),
  "movie candidates deduplicate and cache lookups, reuse PTD metadata, and fail back to direct search",
);
assert(
  movieSuggestionSettingsSource.includes("movieSuggestionEnabled") &&
    movieSuggestionSettingsSource.includes("movieSuggestionCount") &&
    movieSuggestionSettingsSource.includes("movieSuggestionSearchMode"),
  "search settings expose the archived PTPP candidate switch, count, and selection behavior",
);

console.log("MV3 application manifest, entries, and imported framework modules passed smoke checks.");
