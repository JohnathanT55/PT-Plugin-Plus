import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AxiosResponse } from "axios";

import { sanitizeDownloadErrorMessage } from "../../app/src/entries/shared/downloadError.ts";
import Transmission from "../../app/src/packages/downloader/entity/Transmission.ts";

assert.equal(
  sanitizeDownloadErrorMessage(new Error("Downloader rejected the torrent")),
  "Downloader rejected the torrent",
);

const sensitiveMessage = sanitizeDownloadErrorMessage(
  "Request https://tracker.example/download.php?passkey=real-secret failed; Authorization: Bearer auth-secret",
);
assert.equal(sensitiveMessage.includes("tracker.example"), false);
assert.equal(sensitiveMessage.includes("real-secret"), false);
assert.equal(sensitiveMessage.includes("auth-secret"), false);
assert.match(sensitiveMessage, /\[redacted URL\]/);
assert.match(sensitiveMessage, /Authorization: \[redacted\]/);

const structuredMessage = sanitizeDownloadErrorMessage({
  message: "Connection refused",
  cookie: "session=private",
  password: "downloader-password",
  nested: { token: "api-token" },
});
assert.equal(structuredMessage.includes("private"), false);
assert.equal(structuredMessage.includes("downloader-password"), false);
assert.equal(structuredMessage.includes("api-token"), false);
assert.match(structuredMessage, /Connection refused/);

assert.equal(sanitizeDownloadErrorMessage("x".repeat(2500)).length, 2000);

// Transmission reports both new and duplicate torrents as successful RPCs.
const client = new Transmission();
const requests: Array<{ method: string; args: unknown }> = [];
const torrent = { id: 17, name: "fixture", hashString: "a".repeat(40) };
let reply: unknown;
client.request = async <T>(method: string, args?: unknown) => {
  requests.push({ method, args });
  if (method === "torrent-add" && reply instanceof Error) throw reply;
  const data = method === "session-get" ? { arguments: { version: "3.00", "rpc-version": 16 } } : reply;
  return { data } as AxiosResponse<T>;
};
const add = () => client.addTorrent("https://fixture.invalid/file.torrent", {
  localDownload: false,
  label: "example",
  uploadSpeedLimit: 2,
});

reply = { result: "success", arguments: { "torrent-duplicate": torrent } };
assert.deepEqual(await add(), { success: false, duplicate: true });
reply = { result: "invalid or corrupt torrent file", arguments: {} };
await assert.rejects(add, /Transmission: invalid or corrupt torrent file/);
for (const args of [{}, { "torrent-duplicate": {} }, { "torrent-duplicate": torrent, "torrent-added": torrent }]) {
  reply = { result: "success", arguments: args };
  await assert.rejects(add, /Invalid torrent-add response/);
}
reply = new Error("Network Error");
await assert.rejects(add, /Network Error/);
assert.equal(requests.some(({ method }) => method === "torrent-set"), false, "never reconfigure existing tasks");

reply = { result: "success", arguments: { "torrent-added": torrent } };
assert.deepEqual(await add(), { success: true, id: "17" });
assert.deepEqual(requests.filter(({ method }) => method === "torrent-set").map(({ args }) => args), [
  { ids: 17, labels: ["example"] },
  { ids: 17, uploadLimit: 2048, uploadLimited: true },
]);

const downloadDir = path.resolve("app/src/entries/offscreen/utils/download");
const offscreenDownloadSource = [
  fs.readFileSync(path.resolve("app/src/entries/offscreen/utils/download.ts"), "utf8"),
  ...fs
    .readdirSync(downloadDir)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => fs.readFileSync(path.join(downloadDir, f), "utf8")),
].join("\n");
assert.match(
  offscreenDownloadSource,
  /onMessage\(\s*["']setDownloadHistoryStatus["'][\s\S]*?setDownloadStatus\(\s*downloadId\s*,\s*status\s*\)/,
  "offscreen download module must handle setDownloadHistoryStatus RPCs",
);

console.log("Download error sanitization tests passed.");
