import type { IBackupData } from "@ptd/backupServer";
import { BackupFields, type TBackupFields } from "./types.ts";

export interface IBackupRestoreProgress {
  field?: TBackupFields;
  phase: "started" | "field-started" | "field-completed" | "completed";
  completedFields: TBackupFields[];
  totalFields: number;
}

/** Manifest keys are data-domain names (not ZIP filenames); never offer a
 * manifest entry whose body is absent or malformed. Validate before writes. */
export function availableBackupFields(data: IBackupData): TBackupFields[] {
  if (!data || typeof data !== "object" || !data.manifest?.files || typeof data.manifest.files !== "object") {
    throw new Error("Invalid backup manifest");
  }
  return BackupFields.filter((field) => {
    if (!Object.hasOwn(data.manifest!.files!, field)) return false;
    const body = data[field];
    if (body === undefined || body === null || typeof body !== "object") throw new Error(`Missing or invalid backup field: ${field}`);
    if (field === "downloadHistory" && !Array.isArray(body)) throw new Error("Invalid download history backup");
    if (field !== "downloadHistory" && Array.isArray(body)) throw new Error(`Invalid backup field: ${field}`);
    if (field === "cookies" && Object.values(body).some((cookies) => !Array.isArray(cookies))) throw new Error("Invalid cookies backup");
    return true;
  });
}
