import { onMessage, sendMessage } from "@/messages.ts";
import type { IMetadataPiniaStorageSchema } from "@/shared/types.ts";

import {
  getDownloaderConfig,
  getDownloaderInstance,
  runClientBooleanOperation,
  runClientOperation,
} from "./download/client.ts";
import {
  buildDownloadHistory,
  clearDownloadHistory,
  deleteDownloadHistoryById,
  getDownloadHistory,
  getDownloadHistoryById,
  patchDownloadHistory,
  setDownloadHistory,
  setDownloadStatus,
} from "./download/history.ts";
import { downloadTorrent, getTorrentDownloadLink, getTorrentInfoForVerification } from "./download/transfer.ts";

export {
  clearDownloadHistory,
  deleteDownloadHistoryById,
  getDownloadHistory,
  getDownloadHistoryById,
  getDownloaderConfig,
  getDownloaderInstance,
  getTorrentDownloadLink,
  getTorrentInfoForVerification,
  patchDownloadHistory,
  setDownloadHistory,
};

onMessage("getDownloaderConfig", async ({ data: downloaderId }) => await getDownloaderConfig(downloaderId));

onMessage("getDownloaderList", async () => {
  const metadata = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const downloaders = metadata?.downloaders ?? {};
  return Object.entries(downloaders).map(([id, config]) => ({
    id,
    name: config.name ?? "",
    type: config.type ?? "",
    enabled: config.enabled ?? false,
    address: config.address ?? "",
  }));
});

onMessage("getDownloaderVersion", async ({ data: downloaderId }) => {
  return await runClientOperation(downloaderId, "version", (downloader) => downloader.getClientVersion());
});

onMessage("getDownloaderStatus", async ({ data: downloaderId }) => {
  return await runClientOperation(downloaderId, "status", (downloader) => downloader.getClientStatus());
});

onMessage("getDownloaderFreeSpace", async ({ data: downloaderId }) => {
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  return downloaderInstance ? await downloaderInstance.getClientFreeSpace() : "N/A";
});

onMessage("getTorrentDownloadLink", async ({ data: torrent }) => await getTorrentDownloadLink(torrent));

onMessage("getTorrentInfoForVerification", async ({ data: torrent }) => await getTorrentInfoForVerification(torrent));

onMessage("getClientTorrents", async ({ data: downloaderId }) => {
  return await runClientOperation(downloaderId, "list", (downloader) => downloader.getAllTorrents());
});

onMessage("deleteClientTorrent", async ({ data: { downloaderId, id, removeData } }) => {
  return await runClientBooleanOperation(downloaderId, "delete", (downloader) =>
    downloader.removeTorrent(id, removeData ?? false),
  );
});

onMessage("pauseClientTorrent", async ({ data: { downloaderId, id } }) => {
  return await runClientBooleanOperation(downloaderId, "pause", (downloader) => downloader.pauseTorrent(id));
});

onMessage("resumeClientTorrent", async ({ data: { downloaderId, id } }) => {
  return await runClientBooleanOperation(downloaderId, "resume", (downloader) => downloader.resumeTorrent(id));
});

onMessage("createDownloadHistory", async ({ data }) => await setDownloadHistory(buildDownloadHistory(data)));

onMessage("downloadTorrent", async ({ data: downloadOption }) => await downloadTorrent(downloadOption));

onMessage("getDownloadHistory", getDownloadHistory);

onMessage("getDownloadHistoryById", async ({ data: downloadId }) => (await getDownloadHistoryById(downloadId))!);

onMessage("setDownloadHistoryStatus", async ({ data: { downloadId, status } }) => {
  await setDownloadStatus(downloadId, status);
});

onMessage("deleteDownloadHistoryById", async ({ data: downloadId }) => await deleteDownloadHistoryById(downloadId));

onMessage("clearDownloadHistory", clearDownloadHistory);
