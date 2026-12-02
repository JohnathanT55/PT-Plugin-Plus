import { sendMessage } from "@/messages.ts";
import { toPlainSerializable } from "@/shared/serializable.ts";
import type {
  IConfigPiniaStorageSchema,
  IDownloadTorrentOption,
  ITorrentDownloadMetadata,
  TTorrentDownloadKey,
  TTorrentDownloadStatus,
} from "@/shared/types.ts";

import { ptdIndexDb } from "../../adapter/indexdb.ts";

export function buildDownloadHistory(downloadOption: IDownloadTorrentOption): ITorrentDownloadMetadata {
  const { torrent = {}, downloaderId = "local" } = downloadOption;
  return {
    ...downloadOption,
    siteId: torrent.site ?? "unknown",
    torrentId: torrent.id ?? "unknown",
    downloaderId,
    title: torrent.title ?? "unknown",
    subTitle: torrent.subTitle,
    url: torrent.url,
    link: torrent.link,
    downloadAt: +Date.now(),
    downloadStatus: "pending",
  } as ITorrentDownloadMetadata;
}

async function isAllowedSaveDownloadHistory(): Promise<boolean> {
  const configStoreRaw = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema;
  return configStoreRaw?.download?.saveDownloadHistory ?? true;
}

export async function getDownloadHistory() {
  return await (await ptdIndexDb).getAll("download_history");
}

export async function getDownloadHistoryById(downloadId: TTorrentDownloadKey) {
  return await (await ptdIndexDb).get("download_history", downloadId);
}

export async function setDownloadHistory(data: ITorrentDownloadMetadata) {
  const allowedSave = await isAllowedSaveDownloadHistory();
  return allowedSave ? await (await ptdIndexDb).put("download_history", toPlainSerializable(data)) : 0;
}

export async function patchDownloadHistory(downloadId: TTorrentDownloadKey, data: Partial<ITorrentDownloadMetadata>) {
  const allowedSave = await isAllowedSaveDownloadHistory();
  const downloadHistory = await getDownloadHistoryById(downloadId);
  if (allowedSave && downloadHistory) {
    await setDownloadHistory({ ...downloadHistory, ...data });
  }
}

export async function setDownloadStatus(
  downloadId: TTorrentDownloadKey,
  downloadStatus: TTorrentDownloadStatus,
): Promise<TTorrentDownloadStatus> {
  await patchDownloadHistory(downloadId, { downloadStatus }).catch();
  return downloadStatus;
}

export async function deleteDownloadHistoryById(downloadId: TTorrentDownloadKey) {
  return await (await ptdIndexDb).delete("download_history", downloadId);
}

export async function clearDownloadHistory() {
  return await (await ptdIndexDb).clear("download_history");
}
