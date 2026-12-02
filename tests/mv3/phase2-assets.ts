import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { parseTorrentBuffer, uint8ArrayToBase64 } from "../../app/src/packages/downloader/bencode.ts";
import { getParsedTorrentInfoForVerification, type ParsedTorrent } from "../../app/src/packages/downloader/utils.ts";
import { isValidCachedSiteFavicon } from "../../app/src/packages/site/utils/favicon.ts";
import { extractSiteCatalog } from "../../app/vite/extractSiteCatalog.ts";
import { scanMdiIcons } from "../../app/vite/plugin/mdiSvgIcons.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

// 1. Site icon compression, local reference integrity & stale cache invalidation
const siteIconsDir = path.join(repoRoot, "app/public/icons/site");
const siteIconFiles = fs.readdirSync(siteIconsDir);
let totalSiteIconBytes = 0;

for (const fileName of siteIconFiles) {
  const fullPath = path.join(siteIconsDir, fileName);
  const buf = fs.readFileSync(fullPath);
  assert(buf.length > 0, `Site icon must not be empty: ${fileName}`);
  totalSiteIconBytes += buf.length;

  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".png") {
    assert(buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), `Invalid PNG signature: ${fileName}`);
  } else if (ext === ".webp") {
    assert(buf.subarray(0, 4).toString("ascii") === "RIFF", `Invalid WebP signature: ${fileName}`);
  } else if (ext === ".svg") {
    assert(buf.toString("utf8").includes("<svg"), `Invalid SVG content: ${fileName}`);
  } else if (ext === ".ico") {
    assert(buf.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0x01, 0x00])), `Invalid ICO signature: ${fileName}`);
  }
}

assert(
  totalSiteIconBytes < 600 * 1024,
  `Expected compressed icons/site/ < 600 KB, got ${Math.round(totalSiteIconBytes / 1024)} KB`,
);

const defsDir = path.join(repoRoot, "app/src/packages/site/definitions");
const defFiles = fs.readdirSync(defsDir).filter((f) => f.endsWith(".ts"));
for (const defFile of defFiles) {
  const content = fs.readFileSync(path.join(defsDir, defFile), "utf8");
  const match = content.match(/favicon\s*:\s*["']\.\/([^"']+)["']/);
  if (match) {
    assert(
      siteIconFiles.includes(match[1]),
      `Definition ${defFile} references missing local favicon ./${match[1]}`,
    );
  }
}

assert.equal(isValidCachedSiteFavicon("/icons/site/ptmsg.ico", ["ptmsg.png"]), false);
assert.equal(isValidCachedSiteFavicon("/icons/site/ptmsg.png", ["ptmsg.png"]), true);
assert.equal(isValidCachedSiteFavicon("data:image/png;base64,abc", []), true);
assert.equal(isValidCachedSiteFavicon(undefined, ["ptmsg.png"]), false);

// 2. MDI SVG scan completeness (all static + dynamic icons exist in @mdi/js)
const scannedIcons = scanMdiIcons(path.join(repoRoot, "app/src"));
assert(scannedIcons.length >= 200, `Expected >= 200 scanned MDI icons, got ${scannedIcons.length}`);
assert(!fs.existsSync(path.join(repoRoot, "app/public/lib/mdi")), "Legacy app/public/lib/mdi/ directory must be removed");

// 3. Precompiled site catalog parity against definitions/*.ts
const catalog = await extractSiteCatalog(repoRoot);
assert.equal(Object.keys(catalog).length, defFiles.length, "Site catalog must cover every definition file");
assert.equal(catalog.mteam?.id, "mteam");
assert.equal(catalog.mteam?.hasSearch, true);
assert.equal(catalog.mteam?.hasUserInfo, true);
assert(Array.isArray(catalog.mteam?.urls) && catalog.mteam.urls.length > 0, "Site catalog restores URLs");
assert.equal(catalog.rousipro?.id, "rousipro");

// 4. Native Bencode torrent parser golden cases
function bencodeEncode(value: unknown): Buffer {
  if (typeof value === "number") {
    return Buffer.from(`i${value}e`, "ascii");
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([Buffer.from(`${bytes.length}:`, "ascii"), bytes]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return Buffer.concat([Buffer.from(`${bytes.length}:`, "ascii"), bytes]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([Buffer.from("l"), ...value.map(bencodeEncode), Buffer.from("e")]);
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const chunks = [Buffer.from("d")];
    for (const [k, v] of entries) {
      chunks.push(bencodeEncode(k), bencodeEncode(v));
    }
    chunks.push(Buffer.from("e"));
    return Buffer.concat(chunks);
  }
  throw new Error(`Unsupported bencode value: ${String(value)}`);
}

// 4a. Single-file torrent > 4 GiB (tests >32-bit integer handling)
const largeLength = 5 * 1024 * 1024 * 1024 + 12345;
const singleInfo = {
  length: largeLength,
  name: "Ubuntu-24.04.iso",
  "piece length": 262144,
  pieces: Buffer.alloc(20, 0xab),
  private: 1,
};
const singleTorrent = bencodeEncode({ announce: "https://tracker.example/announce", info: singleInfo });
const expectedSingleHash = createHash("sha1").update(bencodeEncode(singleInfo)).digest("hex");
const parsedSingle = await parseTorrentBuffer(new Uint8Array(singleTorrent));
assert.equal(parsedSingle.infoHash, expectedSingleHash);
assert.equal(parsedSingle.name, "Ubuntu-24.04.iso");
assert.equal(parsedSingle.length, largeLength);
assert.deepEqual(parsedSingle.files, [{ path: "Ubuntu-24.04.iso", length: largeLength }]);

const verifiedSingle = getParsedTorrentInfoForVerification({
  name: "Ubuntu-24.04.iso.torrent",
  metadata: {
    arraybuffer: singleTorrent.buffer,
    buffer: new Uint8Array(singleTorrent),
    base64: () => uint8ArrayToBase64(new Uint8Array(singleTorrent)),
    blob: () => new Blob([singleTorrent]),
  },
  info: parsedSingle,
} as ParsedTorrent);
assert.equal(verifiedSingle.infoHash, expectedSingleHash);
assert.equal(verifiedSingle.length, largeLength);

// 4b. Multi-file UTF-8 Chinese path torrent + base64 round-trip
const multiInfo = {
  files: [
    { length: 1024, path: ["fallback.mkv"], "path.utf-8": ["第01集", "测试影片.mkv"] },
    { length: 2048, path: ["subs", "zh.ass"] },
  ],
  name: "fallback-dir",
  "name.utf-8": "合集目录",
  "piece length": 262144,
  pieces: Buffer.alloc(20, 0xcd),
};
const multiTorrent = bencodeEncode({ info: multiInfo });
const expectedMultiHash = createHash("sha1").update(bencodeEncode(multiInfo)).digest("hex");
const parsedMulti = await parseTorrentBuffer(new Uint8Array(multiTorrent));
assert.equal(parsedMulti.infoHash, expectedMultiHash);
assert.equal(parsedMulti.name, "合集目录");
assert.equal(parsedMulti.length, 3072);
assert.deepEqual(parsedMulti.files, [
  { path: "合集目录/第01集/测试影片.mkv", length: 1024 },
  { path: "合集目录/subs/zh.ass", length: 2048 },
]);
assert.equal(uint8ArrayToBase64(new Uint8Array(multiTorrent)), multiTorrent.toString("base64"));

// 4c. Malformed / truncated / missing info inputs throw explicitly
await assert.rejects(() => parseTorrentBuffer(new Uint8Array()), /empty buffer/);
await assert.rejects(() => parseTorrentBuffer(new Uint8Array(bencodeEncode({ announce: "x" }))), /missing info/);
await assert.rejects(() => parseTorrentBuffer(new Uint8Array(Buffer.from("d4:infod1:ai1", "ascii"))), /missing terminator|EOF/);

// 5. Phase 2 UI accessibility & dialog overlay regressions
const vuetifySource = fs.readFileSync(path.join(repoRoot, "app/src/entries/options/plugins/vuetify.ts"), "utf8");
assert(vuetifySource.includes("split(/\\s+/)"), "MdiLookupIcon must split space-separated mdi icon + modifier classes");
assert(vuetifySource.includes("attrs"), "MdiLookupIcon must preserve caller attributes/classes");

const setDownloaderSource = fs.readFileSync(
  path.join(repoRoot, "app/src/entries/options/views/Settings/SetDownloader/Index.vue"),
  "utf8",
);
const filterIconTag = setDownloaderSource.match(/<v-icon[^>]*icon="mdi-filter"[^>]*\/>/);
assert(filterIconTag && filterIconTag[0].includes(":aria-label="), "SetDownloader filter icon button must expose aria-label");

const setSiteAddDialogSource = fs.readFileSync(
  path.join(repoRoot, "app/src/entries/options/views/Settings/SetSite/AddDialog.vue"),
  "utf8",
);
const siteAutocompleteTag = setSiteAddDialogSource.match(/<v-autocomplete[\s\S]*?>/);
assert(siteAutocompleteTag && !/\bautofocus\b/.test(siteAutocompleteTag[0]), "SetSite AddDialog autocomplete must not use autofocus (prevents menu overlay blocking Cancel)");

console.log(
  `Phase 2 asset & bencode verification passed (${siteIconFiles.length} icons = ${Math.round(totalSiteIconBytes / 1024)} KB, ${scannedIcons.length} MDI SVGs, ${Object.keys(catalog).length} catalog sites).`,
);
