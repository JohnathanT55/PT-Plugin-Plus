import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  SOCIAL_PAGE_URL_PATTERNS,
  getHostFromUrl,
  matchContentScriptTarget,
} from "../../app/src/entries/content-script/matchPage.ts";
import {
  PTPP_RUNTIME_BRIDGE_VERSION,
  canSkipPtppRuntimeMigration,
} from "../../app/src/entries/integration/ptppMigration.ts";
import { LEGACY_IMPORT_KEYS, MV3_STORAGE_KEYS } from "../../src/storage/keys.ts";
import { MV3_SCHEMA_VERSION } from "../../src/model/schema.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

// 1. Social matcher parity between lightweight probe and @ptd/social entities
const entityDir = path.join(repoRoot, "app/src/packages/social/entity");
const entityWithMatches = fs
  .readdirSync(entityDir)
  .filter((file) => file.endsWith(".ts"))
  .filter((file) => fs.readFileSync(path.join(entityDir, file), "utf8").includes("export const pageParserMatches"))
  .map((file) => file.replace(/\.ts$/, ""));

assert.deepEqual(
  Object.keys(SOCIAL_PAGE_URL_PATTERNS).sort(),
  entityWithMatches.sort(),
  "Probe social matcher must cover the exact set of @ptd/social entities with pageParserMatches",
);

const doubanEntitySource = fs.readFileSync(path.join(entityDir, "douban.ts"), "utf8");
for (const doubanPattern of ["movie.douban.com/top250", "movie.douban.com/chart", "movie\\.douban\\.com\\/(explore|tv)"]) {
  assert(doubanEntitySource.includes(doubanPattern), `douban.ts must contain expected pattern ${doubanPattern}`);
}

// 2. Content-script lightweight matching cases
const baseMetadata = {
  siteHostMap: {
    "tracker.example.org": "example",
    "disabled.example.org": "disabledSite",
  },
  sites: {
    example: { id: "example", allowContentScript: true },
    disabledSite: { id: "disabledSite", allowContentScript: false },
  },
} as any;

assert.deepEqual(
  matchContentScriptTarget("https://www.imdb.com/title/tt0133093/", { contentScript: { enabled: true } } as any, baseMetadata),
  { socialSite: "imdb" },
);
assert.deepEqual(
  matchContentScriptTarget("https://movie.douban.com/top250", { contentScript: { enabled: true, enabledAtSocialSite: true } } as any, baseMetadata),
  { socialSite: "douban" },
);
assert.deepEqual(
  matchContentScriptTarget("https://bgm.tv/subject/12345", undefined, baseMetadata),
  { socialSite: "bangumi" },
);
assert.deepEqual(
  matchContentScriptTarget("https://www.themoviedb.org/movie/603", undefined, baseMetadata),
  { socialSite: "tmdb" },
);
assert.deepEqual(
  matchContentScriptTarget("https://anidb.net/anime/4563", undefined, baseMetadata),
  { socialSite: "anidb" },
);
assert.deepEqual(
  matchContentScriptTarget("https://www.tvmaze.com/shows/82/game-of-thrones", undefined, baseMetadata),
  { socialSite: "tvmaze" },
);
assert.deepEqual(
  matchContentScriptTarget("https://www.imdb.com/title/tt0133093/", { contentScript: { enabled: true, enabledAtSocialSite: false } } as any, baseMetadata),
  null,
  "disabled social content script must not match social pages",
);
assert.deepEqual(
  matchContentScriptTarget("https://tracker.example.org/torrents.php", undefined, baseMetadata),
  { siteId: "example" },
);
assert.deepEqual(
  matchContentScriptTarget(
    "https://disabled.example.org/torrents.php",
    { contentScript: { enabled: true, allowExceptionSites: true } } as any,
    baseMetadata,
  ),
  null,
  "excluded site must not mount content script",
);
assert.deepEqual(
  matchContentScriptTarget(
    "https://disabled.example.org/torrents.php",
    { contentScript: { enabled: true, allowExceptionSites: false } } as any,
    baseMetadata,
  ),
  { siteId: "disabledSite" },
);
assert.deepEqual(
  matchContentScriptTarget("https://tracker.example.org/torrents.php", { contentScript: { enabled: false } } as any, baseMetadata),
  null,
);
assert.deepEqual(
  matchContentScriptTarget("https://news.ycombinator.com/", undefined, baseMetadata),
  null,
  "unrelated pages must return null without triggering UI mount",
);
assert.equal(getHostFromUrl("https://tracker.example.org:8443/browse"), "tracker.example.org:8443");

// Ensure thin probe and init MutationObserver stay minimal
const probeSource = fs.readFileSync(path.join(repoRoot, "app/src/entries/content-script/index.ts"), "utf8");
assert(!probeSource.includes("@ptd/site") && !probeSource.includes("@ptd/social"), "content-script probe must not statically import @ptd/site or @ptd/social");
assert(!probeSource.includes('sendMessage("getExtStorage"'), "content-script probe reads chrome.storage.local directly without waking SW");

const initSource = fs.readFileSync(path.join(repoRoot, "app/src/entries/content-script/app/init.ts"), "utf8");
assert(!initSource.includes("subtree: true"), "MutationObserver must not watch the full document subtree");

// 3. Runtime migration fast-path gate cases
const validMarker = {
  bridgeVersion: PTPP_RUNTIME_BRIDGE_VERSION,
  migratedAt: 1_700_000_000_000,
  sourceRevision: "4:rev-1",
  sourceSchemaVersion: MV3_SCHEMA_VERSION,
  importedCounts: {
    sites: 1,
    downloaders: 1,
    backupServers: 0,
    userInfoSites: 0,
    downloadHistory: 0,
    collectionItems: 0,
    collectionGroups: 0,
    searchSnapshots: 0,
    keepUploadTasks: 0,
  },
  skippedSiteIds: [],
  skippedDownloaderIds: [],
  warnings: [],
};
const normalizedConfig = {
  backup: {
    encryptionEnabled: false,
    autoUploadUserData: { enabled: false, serverId: "" },
    retry: { max: 3, interval: 5 },
  },
};
const validMv3Envelope = {
  schemaVersion: MV3_SCHEMA_VERSION,
  storageRevision: "4:rev-1",
  data: { storageRevision: "4:rev-1" },
};

assert.deepEqual(
  canSkipPtppRuntimeMigration({
    metadata: { ptppMigration: validMarker },
    config: normalizedConfig,
    [MV3_STORAGE_KEYS.metadata]: validMv3Envelope,
  }),
  validMarker,
  "steady state with matching revision skips full repository load",
);

assert.equal(
  canSkipPtppRuntimeMigration({
    config: normalizedConfig,
    [MV3_STORAGE_KEYS.metadata]: validMv3Envelope,
  }),
  null,
  "missing ptppMigration marker triggers migration check",
);

assert.equal(
  canSkipPtppRuntimeMigration({
    metadata: { ptppMigration: { ...validMarker, bridgeVersion: PTPP_RUNTIME_BRIDGE_VERSION - 1 } },
    config: normalizedConfig,
    [MV3_STORAGE_KEYS.metadata]: validMv3Envelope,
  }),
  null,
  "older bridgeVersion triggers migration check",
);

assert.equal(
  canSkipPtppRuntimeMigration({
    metadata: { ptppMigration: validMarker },
    config: normalizedConfig,
    [MV3_STORAGE_KEYS.metadata]: { ...validMv3Envelope, storageRevision: "4:rev-2", data: { storageRevision: "4:rev-2" } },
  }),
  null,
  "changed MV3 storageRevision triggers migration check",
);

assert.equal(
  canSkipPtppRuntimeMigration({
    metadata: { ptppMigration: validMarker },
    config: { backup: { encryptionEnabled: false } },
    [MV3_STORAGE_KEYS.metadata]: validMv3Envelope,
  }),
  null,
  "unnormalized backup config triggers config merge",
);

assert.equal(
  canSkipPtppRuntimeMigration({
    metadata: { ptppMigration: validMarker },
    config: normalizedConfig,
  }),
  validMarker,
  "stamped profile with no MV3 metadata and no legacy keys skips",
);

assert.equal(
  canSkipPtppRuntimeMigration({
    metadata: { ptppMigration: validMarker },
    config: normalizedConfig,
    [LEGACY_IMPORT_KEYS[0]]: { sites: [] },
  }),
  null,
  "presence of any legacy import key without MV3 metadata triggers migration",
);

console.log("Phase 3 architecture tests passed.");
