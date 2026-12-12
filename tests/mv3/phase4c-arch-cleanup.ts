import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { migrateRestoredConfigState } from "../../app/src/entries/options/stores/configMigration.ts";
import { migrateRestoredMetadataState } from "../../app/src/entries/options/stores/metadataMigration.ts";
import type { IMetadataPiniaStorageSchema } from "../../app/src/entries/shared/types.ts";

// 1. Config restore migration normalizes legacy fields and is idempotent
const legacyConfig: Record<string, unknown> = {
  myDataTableControl: {
    tableFontSize: 12,
    joinTimeWeekOnly: true,
    joinTimeFormat: "alive",
  },
  tableBehavior: {
    DownloadHistory: {
      sortBy: [{ key: "id", order: "asc" }],
    },
    SearchEntity: {
      itemsPerPage: 100,
    },
  },
  downloadFailedRetry: true,
  exceedSizeUnit: "INVALID",
  download: {
    clientAutoRefreshInterval: 1,
  },
  autoBackupData: true,
  autoBackupDataServerId: "bak1",
  backup: {
    encryptionKey: "  secret ",
  },
  signIn: {
    dailyTime: "99:99",
    intervalHours: 999,
  },
  beforeSearchingOptions: {
    getMovieInformation: false,
    maxMovieInformationCount: 99,
    searchModeForItem: "name",
  },
  aiAssistant: {
    enabled: true,
  },
  contentScript: {
    dockSide: "right",
    edgeOffset: 9999,
    verticalRatio: -1,
  },
};

assert.equal(migrateRestoredConfigState(legacyConfig), true);
assert.equal((legacyConfig.myDataTableControl as Record<string, unknown>).tableFontSize, undefined);
assert.equal((legacyConfig.myDataTableControl as Record<string, unknown>).joinTimeWeekOnly, undefined);
assert.deepEqual((legacyConfig.tableBehavior as any).DownloadHistory.sortBy, [{ key: "downloadAt", order: "desc" }]);
assert.equal((legacyConfig.tableBehavior as any).SearchEntity.itemsPerPage, 50);
assert.equal((legacyConfig.download as any).downloadFailedRetry, true);
assert.equal((legacyConfig.download as any).exceedSizeUnit, "GiB");
assert.equal((legacyConfig.download as any).clientAutoRefreshInterval, 30);
assert.equal(legacyConfig.downloadFailedRetry, undefined);
assert.equal((legacyConfig.backup as any).encryptionEnabled, true);
assert.deepEqual((legacyConfig.backup as any).autoUploadUserData, { enabled: true, serverId: "bak1" });
assert.equal(legacyConfig.autoBackupData, undefined);
assert.equal((legacyConfig.signIn as any).dailyTime, "00:00");
assert.equal((legacyConfig.signIn as any).intervalHours, 168);
assert.equal((legacyConfig.searchEntity as any).movieSuggestionEnabled, false);
assert.equal((legacyConfig.searchEntity as any).movieSuggestionCount, 10);
assert.equal((legacyConfig.searchEntity as any).movieSuggestionSearchMode, "title");
assert.equal(legacyConfig.beforeSearchingOptions, undefined);
assert.equal((legacyConfig.mcp as any).enabled, true);
assert.equal(legacyConfig.aiAssistant, undefined);

assert.equal(migrateRestoredConfigState(legacyConfig), false, "second config migration pass is a no-op");
assert.equal((legacyConfig.signIn as any).ocrEndpoint, "https://movie-pilot.org", "legacy missing key keeps its default");
for (const endpoint of [null, "", "https://example.invalid/ocr"]) {
  const state = { signIn: { ocrEndpoint: endpoint } };
  migrateRestoredConfigState(state);
  assert.equal(state.signIn.ocrEndpoint, endpoint ?? "", "cleared OCR stays disabled and custom endpoints are preserved");
  assert.equal(migrateRestoredConfigState(state), false);
}

// 2. Metadata restore migration repairs backup records and siteSignIns and is idempotent
const legacyMetadata = {
  sites: {},
  solutions: {},
  snapshots: {},
  downloaders: {},
  backupServers: {
    bak1: {
      id: "wrong-id",
      name: "WebDAV",
      type: "WebDAV",
      enabled: true,
      backupFields: ["cookies", "config"],
    },
  },
  defaultSolutionId: "default",
  defaultDownloader: {},
  siteDownloadProfiles: {},
  lastSearchFilter: "",
  lastUserInfo: {},
  siteSignIns: {
    pttime: { status: "success", lastAttemptAt: 100 },
  },
  lastDownloader: {},
  lastKeepUpload: {},
  lastUserInfoAutoFlushAt: 0,
  siteHostMap: {},
  siteNameMap: {},
} as unknown as IMetadataPiniaStorageSchema;

assert.equal(migrateRestoredMetadataState(legacyMetadata), true);
assert.equal(legacyMetadata.backupServers.bak1.id, "bak1");
assert.ok(legacyMetadata.backupServers.bak1.backupNamespaceId);
assert.ok(legacyMetadata.backupServers.bak1.backupVerificationKey);
assert.equal(migrateRestoredMetadataState(legacyMetadata), false, "second metadata migration pass is a no-op");

// 3. Phase 4C file-size decomposition bounds
const repoRoot = path.resolve(import.meta.dirname, "../..");
const lineCaps: Array<[string, number]> = [
  ["app/src/entries/options/views/Overview/SearchEntity/Index.vue", 820],
  ["app/src/entries/options/views/Overview/MyCollection/Index.vue", 790],
  ["app/src/entries/options/views/Overview/MyData/Index.vue", 680],
  ["app/src/entries/options/stores/config.ts", 430],
  ["app/src/entries/options/stores/metadata.ts", 630],
];

for (const [relPath, maxLines] of lineCaps) {
  const count = fs.readFileSync(path.join(repoRoot, relPath), "utf8").split(/\r?\n/).length;
  assert(count <= maxLines, `${relPath} should stay <= ${maxLines} lines after Phase 4C split, got ${count}`);
}

// 4. Anti-regression guard: zero @ts-ignore directives remaining in app/src/entries
function walkEntries(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkEntries(abs));
    } else if (/\.(ts|tsx|vue)$/.test(entry.name)) {
      files.push(abs);
    }
  }
  return files;
}

const tsIgnoreFiles: string[] = [];
for (const file of walkEntries(path.join(repoRoot, "app/src/entries"))) {
  const content = fs.readFileSync(file, "utf8");
  if (/@ts-ignore/.test(content)) {
    tsIgnoreFiles.push(path.relative(repoRoot, file).replaceAll("\\", "/"));
  }
}
assert.deepEqual(tsIgnoreFiles, [], `Expected 0 @ts-ignore directives in app/src/entries, found: ${tsIgnoreFiles.join(", ")}`);

console.log("Phase 4C store migration, view split & type debt governance tests passed.");
