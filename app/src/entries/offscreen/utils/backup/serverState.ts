import { getBackupServer } from "@ptd/backupServer";
import AbstractBackupServer from "@ptd/backupServer/AbstractBackupServer.ts";

import { sendMessage } from "@/messages.ts";
import { patchBackupServerRecord, type TBackupServerRecord } from "@/shared/backupServerStorage.ts";
import type { IMetadataPiniaStorageSchema, TBackupServerKey } from "@/shared/types.ts";
import {
  createBackupVerificationKey,
  normalizeBackupRetentionPolicy,
  normalizeBackupVerificationKey,
  normalizeUuid,
} from "@foundation/backup/retention";

import { logger } from "../logger.ts";

const ACTIVE_RESTORE_LEASE_MS = 30 * 60 * 1000;

export async function getBackupServerInstance(backupServerId: TBackupServerKey): Promise<AbstractBackupServer<any>> {
  logger({ msg: `Get backup server instance for ID: ${backupServerId}` });
  const metadataStore = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  const backupServerConfig = metadataStore.backupServers[backupServerId];
  return await getBackupServer(backupServerConfig);
}

export async function patchBackupServer(
  backupServerId: string,
  patch: (server: TBackupServerRecord) => void,
): Promise<TBackupServerRecord> {
  let nextServer: TBackupServerRecord | undefined;
  const updated = await patchBackupServerRecord({
    serverId: backupServerId,
    getMetadata: () => sendMessage("getExtStorage", "metadata") as Promise<IMetadataPiniaStorageSchema>,
    setMetadata: async () => {
      await sendMessage("patchExtStorage", {
        key: "metadata",
        ops: [{ op: "set", path: ["backupServers", backupServerId], value: nextServer }],
      });
    },
    patch: (server) => {
      patch(server);
      nextServer = server;
    },
  });
  if (!updated) throw new Error("Backup server no longer exists.");
  return updated;
}

export async function getNormalizedBackupServer(backupServerId: string) {
  let metadataStore = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  let server = metadataStore.backupServers[backupServerId];
  if (!server) throw new Error("Backup server no longer exists.");
  const namespaceValid = normalizeUuid(server.backupNamespaceId ?? "");
  const verificationKeyValid = normalizeBackupVerificationKey(server.backupVerificationKey ?? "");
  const retentionPolicy = normalizeBackupRetentionPolicy(server.retentionPolicy);
  if (
    !namespaceValid ||
    !verificationKeyValid ||
    JSON.stringify(retentionPolicy) !== JSON.stringify(server.retentionPolicy)
  ) {
    server = await patchBackupServer(backupServerId, (current) => {
      if (!normalizeUuid(current.backupNamespaceId ?? "")) current.backupNamespaceId = crypto.randomUUID();
      if (!normalizeBackupVerificationKey(current.backupVerificationKey ?? "")) {
        current.backupVerificationKey = createBackupVerificationKey();
      }
      current.retentionPolicy = normalizeBackupRetentionPolicy(current.retentionPolicy);
    });
    metadataStore = (await sendMessage("getExtStorage", "metadata")) as IMetadataPiniaStorageSchema;
  }
  return { metadataStore, server };
}

export function activeRestorePaths(server: TBackupServerRecord, now = Date.now()): string[] {
  return Object.entries(server.activeRestorePaths ?? {})
    .filter(([, startedAt]) => Number.isFinite(startedAt) && now - startedAt < ACTIVE_RESTORE_LEASE_MS)
    .map(([path]) => path);
}
