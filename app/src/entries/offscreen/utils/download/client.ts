import { getDownloader } from "@ptd/downloader";

import { sendMessage } from "@/messages.ts";
import { sanitizeDownloadErrorMessage } from "@/shared/downloadError.ts";
import type {
  IClientOperationResult,
  IDownloaderMetadata,
  IMetadataPiniaStorageSchema,
  TClientOperation,
} from "@/shared/types.ts";

export type DownloaderInstance = Awaited<ReturnType<typeof getDownloader>>;

const downloaderInstanceCache = new Map<string, { configKey: string; instance: DownloaderInstance }>();

function getDownloaderConfigKey(config: IDownloaderMetadata): string {
  const { id, type, address, username, password, timeout } = config;
  return JSON.stringify({ id, type, address, username, password, timeout });
}

export async function getDownloaderConfig(downloaderId: string) {
  const metadataStore = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  return metadataStore?.downloaders?.[downloaderId] ?? ({} as IDownloaderMetadata);
}

export async function getDownloaderInstance(downloaderId: string): Promise<DownloaderInstance | null> {
  const downloaderConfig = await getDownloaderConfig(downloaderId);
  if (!downloaderConfig.id) return null;

  const configKey = getDownloaderConfigKey(downloaderConfig);
  const cached = downloaderInstanceCache.get(downloaderId);
  if (cached && cached.configKey === configKey) {
    return cached.instance;
  }

  const instance = await getDownloader(downloaderConfig);
  downloaderInstanceCache.set(downloaderId, { configKey, instance });
  return instance;
}

export async function runClientOperation<T>(
  downloaderId: string,
  action: TClientOperation,
  operation: (downloader: NonNullable<DownloaderInstance>) => Promise<T>,
): Promise<IClientOperationResult<T>> {
  try {
    const downloaderInstance = await getDownloaderInstance(downloaderId);
    if (!downloaderInstance) {
      return {
        success: false,
        action,
        downloaderId,
        error: "下载器不存在、已停用或配置无效",
      };
    }
    return { success: true, action, downloaderId, data: await operation(downloaderInstance) };
  } catch (error) {
    return {
      success: false,
      action,
      downloaderId,
      error: sanitizeDownloadErrorMessage(error) || "下载器请求失败",
    };
  }
}

export async function runClientBooleanOperation(
  downloaderId: string,
  action: Exclude<TClientOperation, "list" | "version" | "status">,
  operation: (downloader: NonNullable<DownloaderInstance>) => Promise<boolean>,
): Promise<IClientOperationResult> {
  const result = await runClientOperation(downloaderId, action, operation);
  if (!result.success || result.data) {
    return { success: result.success, action, downloaderId, error: result.error };
  }
  return { success: false, action, downloaderId, error: "下载器未确认该操作" };
}
