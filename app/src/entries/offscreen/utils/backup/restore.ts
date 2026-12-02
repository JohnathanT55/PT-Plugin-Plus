import { intersection } from "es-toolkit";
import type { IBackupData } from "@ptd/backupServer";

import { sendMessage } from "@/messages.ts";
import type { IExtensionStorageSchema, TExtensionStorageKey } from "@/storage.ts";
import {
  BackupFields,
  type IConfigPiniaStorageSchema,
  type IMetadataPiniaStorageSchema,
  type IRestoreOptions,
  type TBackupFields,
  type TUserInfoStorageSchema,
} from "@/shared/types.ts";
import { availableBackupFields, type IBackupRestoreProgress } from "@/shared/backupRestore.ts";
import { normalizeBackupFields } from "@foundation/backup/policy";
import { extendCookieExpiration, latestRecordsFromHistory, mergeRestoredRecords } from "@foundation/backup/restore";
import { createBackupVerificationKey, normalizeBackupRetentionPolicy } from "@foundation/backup/retention";

import { ptdIndexDb } from "../../adapter/indexdb.ts";

export const storageKey = [
  "config",
  "metadata",
  "userInfo",
  "searchResultSnapshot",
  "keepUploadTask",
] as TExtensionStorageKey[];

export async function restoreBackupData(
  restoreData: IBackupData,
  restoreOptions: IRestoreOptions = {},
  onProgress?: (progress: IBackupRestoreProgress) => void,
): Promise<boolean> {
  const { fields = [], expandCookieMinutes = -1, keepExistUserInfo = true } = restoreOptions;

  const restoreDataExistFields = availableBackupFields(restoreData);
  const restoreFields = intersection(fields, restoreDataExistFields);
  if (!restoreFields.length || restoreFields.length !== new Set(fields).size) {
    throw new Error("Select valid backup fields before restoring");
  }
  const completedFields: TBackupFields[] = [];
  const progress = (phase: IBackupRestoreProgress["phase"], field?: TBackupFields) => {
    if (phase === "field-completed" && field) completedFields.push(field);
    onProgress?.({ phase, field, completedFields: [...completedFields], totalFields: restoreFields.length });
  };
  progress("started");

  if (restoreFields.includes("downloadHistory")) {
    progress("field-started", "downloadHistory");
    const db = await ptdIndexDb;
    await db.clear("download_history");
    for (const downloadHistoryElement of restoreData.downloadHistory) {
      await db.put("download_history", downloadHistoryElement);
    }
    progress("field-completed", "downloadHistory");
  }

  if (restoreFields.includes("collection") && restoreData.collection) {
    progress("field-started", "collection");
    await sendMessage("replacePtppCollectionState", restoreData.collection);
    progress("field-completed", "collection");
  }

  for (const field of storageKey.toReversed()) {
    if (restoreFields.includes(field as TBackupFields)) {
      progress("field-started", field as TBackupFields);
      let fieldData = restoreData[field] as IExtensionStorageSchema[typeof field];
      if (fieldData) {
        if (field === "config") {
          const configData = fieldData as IConfigPiniaStorageSchema;
          const currentConfig = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema | undefined;
          configData.backup ??= {
            encryptionKey: "",
            encryptionEnabled: false,
            enabledAutoBackup: false,
            autoUploadUserData: { enabled: false, serverId: "" },
            retry: { max: 3, interval: 5 },
          };
          // Keep the current browser's local recovery secret out of restored archives.
          configData.backup.encryptionKey = currentConfig?.backup?.encryptionKey ?? "";
          configData.backup.encryptionEnabled = currentConfig?.backup?.encryptionEnabled ?? false;
          configData.backup.autoUploadUserData ??= { enabled: false, serverId: "" };
          configData.backup.retry ??= { max: 3, interval: 5 };
        }
        if (field === "metadata") {
          const metadataData = fieldData as IMetadataPiniaStorageSchema;
          for (const server of Object.values(metadataData.backupServers ?? {})) {
            const normalized = normalizeBackupFields(server.backupFields, server.backupFieldsVersion, BackupFields);
            server.backupFields = normalized.fields as typeof server.backupFields;
            server.backupFieldsVersion = normalized.version;
            // Restored metadata must never authorize deletion in this browser.
            server.backupNamespaceId = crypto.randomUUID();
            server.backupVerificationKey = createBackupVerificationKey();
            server.retentionPolicy = normalizeBackupRetentionPolicy(server.retentionPolicy);
            delete server.pendingCleanup;
            delete server.activeRestorePaths;
          }
        }
        if (field === "userInfo" && keepExistUserInfo) {
          const userInfoStore = ((await sendMessage("getExtStorage", "userInfo")) ?? {}) as TUserInfoStorageSchema;
          fieldData = mergeRestoredRecords(
            fieldData as unknown as Record<string, unknown>,
            userInfoStore as unknown as Record<string, unknown>,
            true,
          ) as TUserInfoStorageSchema;
        }

        await sendMessage("setExtStorage", { key: field, value: fieldData });
        if (field === "userInfo" && !keepExistUserInfo && !restoreFields.includes("metadata")) {
          const metadataData = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
          metadataData.lastUserInfo = latestRecordsFromHistory(fieldData as TUserInfoStorageSchema);
          await sendMessage("setExtStorage", { key: "metadata", value: metadataData });
        }
      }
      progress("field-completed", field as TBackupFields);
    }
  }

  if (restoreFields.includes("cookies")) {
    progress("field-started", "cookies");
    const now = new Date().getTime() / 1000;

    for (const cookieData of Object.values(restoreData.cookies!)) {
      for (const cookie of cookieData) {
        cookie.expirationDate = extendCookieExpiration(cookie.expirationDate, expandCookieMinutes, now);
        await sendMessage("setCookie", cookie as unknown as chrome.cookies.SetDetails);
      }
    }
    progress("field-completed", "cookies");
  }
  progress("completed");
  return true;
}
