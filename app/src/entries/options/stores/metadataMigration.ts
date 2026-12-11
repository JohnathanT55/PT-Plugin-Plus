import { normalizeBackupFields, repairBackupServerRecordIds } from "@foundation/backup/policy";
import {
  createBackupVerificationKey,
  normalizeBackupRetentionPolicy,
  normalizeBackupVerificationKey,
  normalizeUuid,
} from "@foundation/backup/retention";

import { normalizeSiteSignInRecord } from "@/shared/siteSignIn.ts";
import {
  BackupFields,
  type IBackupServerMetadata,
  type IMetadataPiniaStorageSchema,
} from "@/shared/types.ts";

/**
 * Normalize and repair restored `metadata` Pinia state in-place.
 * Returns true when any record changed so callers can persist once.
 */
export function migrateRestoredMetadataState(state: IMetadataPiniaStorageSchema): boolean {
  let needsSave = repairBackupServerRecordIds(state.backupServers);

  for (const [siteId, record] of Object.entries(state.siteSignIns ?? {})) {
    const normalized = normalizeSiteSignInRecord(record);
    if (JSON.stringify(normalized) !== JSON.stringify(record)) {
      state.siteSignIns[siteId] = normalized;
      needsSave = true;
    }
  }

  for (const server of Object.values(state.backupServers ?? {})) {
    const normalized = normalizeBackupFields(server.backupFields, server.backupFieldsVersion, BackupFields);
    if (normalized.changed) {
      server.backupFields = normalized.fields as IBackupServerMetadata["backupFields"];
      server.backupFieldsVersion = normalized.version;
      needsSave = true;
    }
    if (!normalizeUuid(server.backupNamespaceId ?? "")) {
      server.backupNamespaceId = crypto.randomUUID();
      needsSave = true;
    }
    if (!normalizeBackupVerificationKey(server.backupVerificationKey ?? "")) {
      server.backupVerificationKey = createBackupVerificationKey();
      needsSave = true;
    }
    const retentionPolicy = normalizeBackupRetentionPolicy(server.retentionPolicy);
    if (JSON.stringify(retentionPolicy) !== JSON.stringify(server.retentionPolicy)) {
      server.retentionPolicy = retentionPolicy;
      needsSave = true;
    }
  }

  return needsSave;
}
