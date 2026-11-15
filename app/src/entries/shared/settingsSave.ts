import { TOOLBAR_POSITION_VERSION } from "./toolbarPosition.ts";

type JsonObject = Record<string, any>;
export type BackupRetryServer = { lastBackupTrigger?: string; backupRetryAt?: number };

/** Keep the normal options-page toolbar save behavior available to MCP writes. */
export function prepareToolbarSettingsSave(config: JsonObject): void {
  if (!config.contentScript || typeof config.contentScript !== "object") return;
  config.contentScript.toolbarPositionVersion = TOOLBAR_POSITION_VERSION;
}

/**
 * Mirrors UserInfoWindow.beforeSave. Returns retrying server IDs that are no
 * longer the selected auto-upload target so callers can cancel those jobs.
 */
export function prepareUserDataSettingsSave(
  config: JsonObject,
  backupServers: Record<string, BackupRetryServer> | undefined,
): string[] {
  const autoUpload = config.backup?.autoUploadUserData;
  if (!autoUpload || typeof autoUpload !== "object") return [];

  const servers = backupServers ?? {};
  if (autoUpload.enabled && !servers[autoUpload.serverId]) {
    autoUpload.serverId = Object.keys(servers)[0] ?? "";
    if (!autoUpload.serverId) autoUpload.enabled = false;
  }

  return Object.entries(servers)
    .filter(([serverId, server]) =>
      server.lastBackupTrigger === "userDataRefresh" &&
      server.backupRetryAt &&
      (!autoUpload.enabled || autoUpload.serverId !== serverId),
    )
    .map(([serverId]) => serverId);
}

/** Validate conditional settings that cannot be represented by scalar bounds. */
export function validateConditionalSettings(
  config: JsonObject,
  backupServers: Record<string, BackupRetryServer> | undefined,
  changedPaths: Set<string>,
): Array<{ path: string; message: string }> {
  const errors: Array<{ path: string; message: string }> = [];
  const autoUpload = config.backup?.autoUploadUserData;
  const autoUploadTouched = changedPaths.has("backup.autoUploadUserData.enabled") || changedPaths.has("backup.autoUploadUserData.serverId");
  if (autoUploadTouched && autoUpload?.enabled === true) {
    if (typeof autoUpload.serverId !== "string" || !autoUpload.serverId) {
      errors.push({ path: "backup.autoUploadUserData.serverId", message: "启用自动上传时必须选择备份服务器" });
    } else if (!backupServers?.[autoUpload.serverId]) {
      errors.push({ path: "backup.autoUploadUserData.serverId", message: "所选备份服务器不存在" });
    }
  }
  const afterTime = config.userInfo?.autoReflush?.afterTime;
  if (changedPaths.has("userInfo.autoReflush.afterTime") && typeof afterTime === "string" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(afterTime)) {
    errors.push({ path: "userInfo.autoReflush.afterTime", message: "时间必须使用 HH:mm 格式" });
  }
  return errors;
}
