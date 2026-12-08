import { defineExtensionStorage } from "@webext-core/storage";

import {
  IConfigPiniaStorageSchema,
  IMetadataPiniaStorageSchema,
  TUserInfoStorageSchema,
  TSearchResultSnapshotStorageSchema,
  TKeepUploadTaskStorageSchema,
  TDurableTaskStorageSchema,
  IDownloadBatchStorageSchema,
} from "@/shared/types.ts";
import type { IMcpOperationSnapshot } from "@/offscreen/utils/mcpOperationService.ts";

export interface IExtensionStorageSchema {
  // 既可以被 pinia 使用，也可以被其他地方使用
  config: IConfigPiniaStorageSchema;

  metadata: IMetadataPiniaStorageSchema;

  userInfo: TUserInfoStorageSchema; // 用于存储用户信息
  searchResultSnapshot: TSearchResultSnapshotStorageSchema; // 用于存储搜索结果快照
  keepUploadTask: TKeepUploadTaskStorageSchema; // 用于存储辅种任务
  pendingOneShotTasks: TDurableTaskStorageSchema; // 不进入备份的 MV3 一次性后台任务
  downloadBatchResults: IDownloadBatchStorageSchema; // 不进入备份的后台批量任务与结果
  // MCP operation journal; intentionally excluded from user-data backups.
  mcpOperations: IMcpOperationSnapshot;
  // Random id of this browser profile's PTPP install for MCP session
  // replacement; not user data and excluded from backups.
  mcpInstanceId: string;
}

export type TExtensionStorageKey = keyof IExtensionStorageSchema;

/**
 * 注意 extStore 不能在 offscreen 中使用，如果在 offscreen 中有需要，请使用 sw 提供的 sendMessage('getExtStorage' | 'setExtStorage')
 */
export const extStorage = defineExtensionStorage<IExtensionStorageSchema>(chrome.storage.local);
