import axios, { type AxiosRequestConfig } from "axios";
import { stringify } from "urlencode";
import { toMerged } from "es-toolkit";
import { isEmpty } from "es-toolkit/compat";

import { getParsedTorrentInfoForVerification, getRemoteTorrentFile, type CAddTorrentOptions } from "@ptd/downloader";
import type { ITorrent } from "@ptd/site";

import { sendMessage } from "@/messages.ts";
import { sanitizeDownloadErrorMessage } from "@/shared/downloadError.ts";
import type {
  AugmentedRequired,
  IConfigPiniaStorageSchema,
  IDownloadTorrentOption,
  IDownloadTorrentResult,
  TTorrentDownloadStatus,
} from "@/shared/types.ts";

import { logger } from "../logger.ts";
import { getSiteInstance } from "../site.ts";
import { getDownloaderConfig, getDownloaderInstance } from "./client.ts";
import { buildDownloadHistory, patchDownloadHistory, setDownloadHistory, setDownloadStatus } from "./history.ts";

type TLocalDownloadOption = AugmentedRequired<IDownloadTorrentOption, "downloadId" | "localDownloadMethod">;
type TRemoteDownloadOption = AugmentedRequired<
  IDownloadTorrentOption,
  "downloadId" | "downloaderId" | "addTorrentOptions"
>;

const lastSiteDownloadAt = new Map<string, number>();

export async function getTorrentDownloadLink(torrent: ITorrent) {
  const site = await getSiteInstance<"public">(torrent.site);
  return await site.getTorrentDownloadLink(torrent);
}

export async function getTorrentInfoForVerification(torrent: ITorrent) {
  const downloadUrl = await getTorrentDownloadLink(torrent);
  const siteInstance = await getSiteInstance<"public">(torrent.site);

  const downloadRequestConfig = await siteInstance.getTorrentDownloadRequestConfig(torrent);
  downloadRequestConfig.url = downloadUrl;
  downloadRequestConfig.responseType = "arraybuffer";

  const parsedTorrent = await getRemoteTorrentFile(downloadRequestConfig);

  return getParsedTorrentInfoForVerification(parsedTorrent);
}

async function downloadTorrentToLocalFile(
  downloadOption: TLocalDownloadOption,
  downloadRequestConfig: AxiosRequestConfig,
): Promise<TTorrentDownloadStatus> {
  let { torrent, localDownloadMethod = "web", downloadId } = downloadOption;
  let downloadStatus: TTorrentDownloadStatus = "downloading";

  const downloadUri = axios.getUri(downloadRequestConfig);
  const {
    method: downloadMethod = "GET",
    data: downloadData = {},
    headers: downloadHeaders = {} as Record<string, string>,
  } = downloadRequestConfig;

  if (localDownloadMethod === "web") {
    if (downloadMethod.toUpperCase() === "GET" && isEmpty(downloadHeaders)) {
      logger({ msg: `Download torrent file with web method: ${downloadUri}` });
      window.open(downloadUri, "_blank");
      return await setDownloadStatus(downloadId, "completed");
    } else {
      localDownloadMethod = "extension";
    }
  }

  if (localDownloadMethod === "browser" && ["GET", "POST"].includes(downloadMethod.toUpperCase())) {
    try {
      const downloadOptions: chrome.downloads.DownloadOptions = {
        url: downloadUri,
        conflictAction: "uniquify",
        method: downloadMethod.toUpperCase() as "GET" | "POST",
      };

      if (downloadMethod.toUpperCase() === "POST" && !isEmpty(downloadData ?? {})) {
        downloadOptions.body = stringify(downloadData);
      }

      if (!isEmpty(downloadHeaders)) {
        downloadOptions.headers = Object.entries(downloadHeaders).map(([name, value]) => ({ name, value }));
      }

      logger({ msg: `Download torrent file with browser method: ${downloadUri}`, data: downloadOptions });
      await sendMessage("downloadFile", downloadOptions);
      return await setDownloadStatus(downloadId, "completed");
    } catch {
      localDownloadMethod = "extension";
    }
  } else {
    localDownloadMethod = "extension";
  }

  if (localDownloadMethod === "extension") {
    try {
      logger({ msg: `Download torrent file with extension method: ${downloadUri}`, data: downloadRequestConfig });

      const torrentInstance = await getRemoteTorrentFile(downloadRequestConfig);
      const torrentUrl = URL.createObjectURL(torrentInstance.metadata.blob());
      let filename = torrentInstance.name;
      if (filename === "1.torrent") {
        filename = `[${torrent.site}] ${torrent.title}.torrent`;
      }

      await sendMessage("downloadFile", { url: torrentUrl, filename, conflictAction: "uniquify" });
      downloadStatus = await setDownloadStatus(downloadId, "completed");
      URL.revokeObjectURL(torrentUrl);
    } catch {
      downloadStatus = await setDownloadStatus(downloadId, "failed");
    }
  }

  return downloadStatus;
}

async function downloadTorrentToRemote(
  downloadOption: TRemoteDownloadOption,
  downloadRequestConfig: AxiosRequestConfig,
): Promise<Pick<IDownloadTorrentResult, "downloadStatus" | "errorMessage">> {
  const { torrent, downloaderId, addTorrentOptions, downloadId } = downloadOption;
  let downloadStatus: TTorrentDownloadStatus = "failed";
  let errorMessage: string | undefined;

  const downloaderConfig = await getDownloaderConfig(downloaderId);
  if (downloaderConfig.id && downloaderConfig.enabled) {
    const downloaderInstance = await getDownloaderInstance(downloaderId);
    if (!downloaderInstance) {
      return { downloadStatus, errorMessage: `Downloader not found: ${downloaderId}` };
    }
    if (addTorrentOptions.localDownload) {
      addTorrentOptions.localDownloadOption = downloadRequestConfig;
    }

    const loggerData = { torrent, downloaderId, downloadRequestConfig, addTorrentOptions } as Record<string, any>;
    try {
      logger({ msg: "downloadTorrentToDownloader", data: loggerData });
      const addTorrentResult = await downloaderInstance.addTorrent(downloadRequestConfig.url!, addTorrentOptions);
      loggerData.addTorrentResult = addTorrentResult;
      if (addTorrentResult?.duplicate) {
        logger({ msg: "Torrent already exists in downloader", data: loggerData });
        downloadStatus = "duplicate";
      } else if (addTorrentResult?.success === true) {
        logger({ msg: "Successfully added torrent to downloader", data: loggerData });
        downloadStatus = "completed";
      } else {
        logger({ msg: "Failed to add torrent to downloader", data: loggerData });
        errorMessage = sanitizeDownloadErrorMessage(addTorrentResult?.message || "下载器未确认添加成功，未返回具体原因。");
      }
      await patchDownloadHistory(downloadId, { addTorrentResult }).catch(() => undefined);
    } catch (e) {
      logger({ msg: "Error adding torrent to downloader", data: loggerData });
      errorMessage = sanitizeDownloadErrorMessage(e);
    }
  } else {
    errorMessage = `Downloader is missing or disabled: ${downloaderId}`;
  }

  return { downloadStatus, errorMessage };
}

export async function downloadTorrent(downloadOption: IDownloadTorrentOption) {
  const configStoreRaw = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema;

  const { torrent, downloaderId = "local", addTorrentOptions = {} as CAddTorrentOptions } = downloadOption;
  const isDownloadToLocalFile: boolean = downloaderId === "local";

  let downloadId = downloadOption.downloadId!;
  if (typeof downloadOption.downloadId === "undefined") {
    const downloadHistory = buildDownloadHistory(downloadOption);
    downloadOption.downloadId = downloadId = await setDownloadHistory(downloadHistory);
  }
  logger({ msg: `generate download torrent task #${downloadOption.downloadId}`, data: downloadOption });
  let downloadStatus = await setDownloadStatus(downloadId!, "pending");
  let errorMessage: string | undefined;

  let downloadRequestConfig: AxiosRequestConfig = { url: torrent.link, method: "GET", timeout: 30e3 };

  if (torrent.site) {
    const siteInstance = await getSiteInstance<"public">(torrent.site);

    if (
      siteInstance.downloadInterval > 0 &&
      !(isDownloadToLocalFile && configStoreRaw?.download?.ignoreSiteDownloadIntervalWhenLocalDownload)
    ) {
      const leftInterval =
        siteInstance.downloadInterval * 1000 - (new Date().getTime() - (lastSiteDownloadAt.get(torrent.site) ?? 0));

      if (leftInterval > 0) {
        logger({ msg: `Site ${torrent.site} download interval not reached, waiting...` });
        await sendMessage("reDownloadTorrent", { ...downloadOption, downloadId, leftInterval });
        return {
          downloadId,
          downloadStatus: await setDownloadStatus(downloadId, "pending"),
        } as IDownloadTorrentResult;
      }

      lastSiteDownloadAt.set(torrent.site, new Date().getTime());
    }

    if (!isDownloadToLocalFile && (siteInstance.userConfig?.uploadSpeedLimit ?? 0) > 0) {
      addTorrentOptions.uploadSpeedLimit = siteInstance.userConfig.uploadSpeedLimit;
    }

    downloadRequestConfig = toMerged(
      downloadRequestConfig,
      await siteInstance.getTorrentDownloadRequestConfig(torrent as ITorrent),
    );
  }
  await patchDownloadHistory(downloadId!, { downloadRequestConfig }).catch();

  try {
    downloadStatus = await setDownloadStatus(downloadId, "downloading");
    if (isDownloadToLocalFile) {
      downloadOption.localDownloadMethod ??= configStoreRaw?.download?.localDownloadMethod ?? "web";
      downloadStatus = await downloadTorrentToLocalFile(downloadOption as TLocalDownloadOption, downloadRequestConfig);
    } else {
      addTorrentOptions.localDownload ??= true;
      if (!(configStoreRaw?.download?.allowDirectSendToClient ?? false)) {
        addTorrentOptions.localDownload = true;
      }
      downloadOption.addTorrentOptions = addTorrentOptions;
      const remoteResult = await downloadTorrentToRemote(
        downloadOption as TRemoteDownloadOption,
        downloadRequestConfig,
      );
      downloadStatus = remoteResult.downloadStatus;
      errorMessage = remoteResult.errorMessage;
    }
  } catch (e) {
    downloadStatus = "failed";
    errorMessage = sanitizeDownloadErrorMessage(e);
  }

  // Persist retry waits through the SW alarm coordinator instead of sleeping offscreen.
  if (
    !isDownloadToLocalFile &&
    downloadStatus === "failed" &&
    (configStoreRaw?.download?.downloadFailedRetry ?? false)
  ) {
    const retryIndex = Math.max(0, downloadOption.retryIndex ?? 0);
    const retryMax = Math.max(0, Number(configStoreRaw.download.downloadFailedFailedRetryCount ?? 0));
    if (retryIndex < retryMax) {
      const retryIntervalSeconds = Math.max(0, Number(configStoreRaw.download.downloadFailedFailedRetryInterval ?? 0));
      logger({
        msg: `Download task #${downloadId} failed; scheduling retry #${retryIndex + 1}/${retryMax}.`,
      });
      await sendMessage("reDownloadTorrent", {
        ...downloadOption,
        downloadId,
        retryIndex: retryIndex + 1,
        leftInterval: retryIntervalSeconds * 1000,
      });
      downloadStatus = "pending";
    }
  }

  await patchDownloadHistory(downloadId, {
    downloadStatus,
    errorMessage: errorMessage ? sanitizeDownloadErrorMessage(errorMessage) : undefined,
  }).catch();
  return { downloadId, downloadStatus, errorMessage } as IDownloadTorrentResult;
}
