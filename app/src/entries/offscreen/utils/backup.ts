import { formatDate } from "date-fns";
import type { IBackupData } from "@ptd/backupServer";
import { backupDataToJSZipBlob } from "@ptd/backupServer/utils.ts";

import { onMessage, sendMessage } from "@/messages.ts";
import {
  BackupFields,
  type IConfigPiniaStorageSchema,
  type IMetadataPiniaStorageSchema,
  type TBackupFields,
} from "@/shared/types.ts";
import { getEffectiveBackupEncryptionKey, prepareConfigForBackup } from "@foundation/backup/policy";
import {
  createBackupFilename,
  createBackupScopeFingerprint,
  createBackupVerificationKey,
  parseBackupFilename,
  type IBackupExportResult,
  type IBackupIdentity,
} from "@foundation/backup/retention";

import { logger } from "./logger.ts";
import { ptdIndexDb } from "../adapter/indexdb.ts";
import { getBackupServerInstance, getNormalizedBackupServer, patchBackupServer } from "./backup/serverState.ts";
import {
  buildBackupCleanupPreview,
  getBackupHistory,
  prepareBackupCleanup,
  resumeBackupCleanup,
} from "./backup/cleanup.ts";
import { restoreBackupData, storageKey } from "./backup/restore.ts";

export { getBackupHistory, getBackupServerInstance, restoreBackupData, storageKey };

function prepareMetadataForBackup(metadata: IMetadataPiniaStorageSchema): IMetadataPiniaStorageSchema {
  const prepared = structuredClone(metadata);
  for (const server of Object.values(prepared.backupServers ?? {})) {
    // Bound to the current browser and remote inventory; never export into a ZIP.
    delete server.backupVerificationKey;
    delete server.pendingCleanup;
    delete server.activeRestorePaths;
  }
  return prepared;
}

export async function createBackupData(backupFields: TBackupFields[] = []): Promise<IBackupData> {
  const metadataStore = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;

  const backupData: IBackupData = {};

  if (backupFields.includes("cookies")) {
    const cookies = {} as Required<IBackupData>["cookies"];
    for (const siteHost in metadataStore.siteHostMap) {
      const siteHostCookies = await sendMessage("getAllCookies", { domain: siteHost });
      if (siteHostCookies.length > 0) {
        cookies[siteHost] = siteHostCookies;
      }
    }
    backupData.cookies = cookies;
  }

  for (const field of storageKey) {
    if (backupFields.includes(field as TBackupFields)) {
      const fieldData = await sendMessage("getExtStorage", field);
      backupData[field] =
        field === "config"
          ? prepareConfigForBackup(fieldData as IConfigPiniaStorageSchema)
          : field === "metadata"
            ? prepareMetadataForBackup(fieldData as IMetadataPiniaStorageSchema)
            : fieldData;
    }
  }

  if (backupFields.includes("downloadHistory")) {
    backupData["downloadHistory"] = await (await ptdIndexDb).getAll("download_history");
  }

  // Favorites live in the SW-owned versioned compatibility repository.
  if (backupFields.includes("collection")) {
    backupData["collection"] = await sendMessage("getPtppCollectionState", undefined);
  }

  backupData.manifest = {
    time: new Date().getTime(),
    version: `PT-Plugin-Plus MV3 (${__EXT_VERSION__})`,
  };

  logger({
    msg: `A Backup data created at ${formatDate(backupData.manifest.time!, "yyyy-MM-dd HH:mm:ss")}`,
    data: Object.keys(backupData),
  });
  return backupData;
}

function isFullBackup(fields: readonly TBackupFields[]): boolean {
  return BackupFields.length === new Set(fields).size && BackupFields.every((field) => fields.includes(field));
}

export async function exportBackupData(
  backupServerId: string | "local",
  backupFields: TBackupFields[] = [],
  trigger: "manual" | "interval" | "userDataRefresh" = "manual",
): Promise<IBackupExportResult> {
  const createdAt = Date.now();
  const backupId = crypto.randomUUID();
  const normalizedServer =
    backupServerId === "local" ? undefined : (await getNormalizedBackupServer(backupServerId)).server;
  const namespaceId = normalizedServer?.backupNamespaceId ?? crypto.randomUUID();
  const verificationKey = normalizedServer?.backupVerificationKey ?? createBackupVerificationKey();

  const configStore = (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema;
  const encryptionKey = getEffectiveBackupEncryptionKey(
    configStore?.backup?.encryptionEnabled,
    configStore?.backup?.encryptionKey,
  );
  const identityBase: Omit<IBackupIdentity, "filename" | "schemaVersion" | "verificationSignature"> = {
    backupId,
    namespaceId,
    serverId: backupServerId,
    createdAt,
    trigger,
    scope: {
      kind: isFullBackup(backupFields) ? "full" : "selected",
      fields: [...new Set(backupFields)].sort(),
      fingerprint: createBackupScopeFingerprint(backupFields),
    },
    encryption: encryptionKey ? "encrypted" : "plain",
  };
  const backupFilename = createBackupFilename(identityBase, verificationKey);
  const verificationSignature = parseBackupFilename(backupFilename)?.verificationSignature;
  if (!verificationSignature) throw new Error("Generated backup filename could not be verified.");
  const identity: IBackupIdentity = {
    ...identityBase,
    schemaVersion: 1,
    filename: backupFilename,
    verificationSignature,
  };
  const backupData = await createBackupData(backupFields);
  backupData.manifest = {
    ...backupData.manifest,
    time: createdAt,
    backupIdentity: identity,
  };

  logger({
    msg: `Exporting backup data to ${backupServerId}`,
    data: { backupFields, backupFilename, trigger, scopeFingerprint: identity.scope.fingerprint },
  });
  if (backupServerId === "local") {
    const jsZipBlob = await backupDataToJSZipBlob(backupData, encryptionKey);
    const blobUrl = URL.createObjectURL(jsZipBlob);
    await sendMessage("downloadFile", { url: blobUrl, filename: backupFilename, conflictAction: "uniquify" });
    return { ok: true, local: true, filename: backupFilename, identity };
  }

  const backupServerInstance = await getBackupServerInstance(backupServerId);
  backupServerInstance.setEncryptionKey(encryptionKey);
  const uploaded = await backupServerInstance.addFile(backupFilename, backupData);
  if (!uploaded) return { ok: false, local: false, filename: backupFilename, identity, verifiedRemote: false };

  // Re-list and verify strict identity before any automatic cleanup considers deletion.
  const listed = await backupServerInstance.list();
  const remote = listed.find((file) => file.filename === backupFilename);
  const parsed = parseBackupFilename(remote?.filename ?? "");
  if (
    !remote ||
    !parsed ||
    parsed.backupId !== backupId ||
    parsed.namespaceId !== namespaceId ||
    parsed.verificationSignature !== verificationSignature
  ) {
    throw new Error("Uploaded backup could not be verified in the remote listing.");
  }
  return {
    ok: true,
    local: false,
    filename: backupFilename,
    path: remote.path,
    identity,
    verifiedRemote: true,
  };
}

export async function deleteBackupHistory(backupServerId: string, path: string): Promise<boolean> {
  const backupServerInstance = await getBackupServerInstance(backupServerId);
  return await backupServerInstance.deleteFile(path);
}

export async function getRemoteBackupData(
  backupServerId: string,
  path: string,
  decryptKey: string = "",
): Promise<IBackupData> {
  await patchBackupServer(backupServerId, (server) => {
    server.activeRestorePaths ??= {};
    server.activeRestorePaths[path] = Date.now();
  });
  try {
    const backupServerInstance = await getBackupServerInstance(backupServerId);
    backupServerInstance.setEncryptionKey(decryptKey);
    return await backupServerInstance.getFile(path);
  } finally {
    await patchBackupServer(backupServerId, (server) => {
      if (server.activeRestorePaths) delete server.activeRestorePaths[path];
    }).catch(() => undefined);
  }
}

onMessage("exportBackupData", async ({ data: { backupServerId, backupFields, trigger = "manual" } }) => {
  return await exportBackupData(backupServerId, backupFields, trigger);
});

onMessage("restoreBackupData", async ({ data: { restoreData, restoreOptions = {} } }) => {
  return await restoreBackupData(restoreData, restoreOptions);
});

onMessage("getBackupHistory", async ({ data: backupServerId }) => {
  return await getBackupHistory(backupServerId);
});

onMessage("previewBackupCleanup", async ({ data }) => {
  return await buildBackupCleanupPreview(data.backupServerId, {
    includeLegacyOnce: data.includeLegacyOnce,
    protectedPaths: data.protectedPaths,
    forcePolicy: true,
  });
});

onMessage("prepareBackupCleanup", async ({ data }) => {
  return await prepareBackupCleanup(data, data.mode);
});

onMessage("resumeBackupCleanup", async ({ data }) => {
  return await resumeBackupCleanup(data.backupServerId, data.runId);
});

onMessage("deleteBackupHistory", async ({ data: { backupServerId, path } }) => {
  return await deleteBackupHistory(backupServerId, path);
});

onMessage("getRemoteBackupData", async ({ data: { backupServerId, path, decryptKey = "" } }) => {
  return await getRemoteBackupData(backupServerId, path, decryptKey);
});
