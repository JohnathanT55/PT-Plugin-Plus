import { format } from "date-fns";
import { EResultParseStatus, type TSiteID } from "@ptd/site/types/base.ts";

import { extStorage } from "@/storage.ts";
import { sendMessage } from "@/messages.ts";
import type { IConfigPiniaStorageSchema, TBackupTrigger } from "@/shared/types.ts";
import type { IDurableTask } from "@foundation/tasks/durable";
import type { TDurableTaskPayload } from "@/shared/types.ts";
import { shouldUploadAfterUserRefresh } from "@foundation/backup/policy";

import { setupOffscreenDocument } from "../offscreen.ts";

const USER_INFO_RETRY_TASK_ID = "user-info-retry";

export interface IUserInfoJobDeps {
  scheduleTask: (task: { id: string; runAt: number; payload: TDurableTaskPayload }) => Promise<unknown>;
  runBackupWithRetry: (serverId: string, trigger: TBackupTrigger, retryIndex?: number) => Promise<boolean>;
}

export function createAutoFlushUserInfoJob(deps: IUserInfoJobDeps) {
  return function autoFlushUserInfo(retryIndex: number = 0) {
    return async () => {
      await setupOffscreenDocument();

      const configStore = (await extStorage.getItem("config"))!;

      const {
        enabled = false,
        interval = 1,
        afterTime = "00:00",
        retry: { max: retryMax = 0, interval: retryInterval = 5 } = {},
      } = configStore?.userInfo?.autoReflush ?? {};

      if (!enabled) {
        return;
      }

      const curDate = new Date();
      const curDateFormat = format(curDate, "yyyy-MM-dd");
      let metadataStore = (await extStorage.getItem("metadata"))!;

      if (retryIndex === 0) {
        const [afterHour, afterMinute] = afterTime.split(":").map((v) => parseInt(v));
        if (
          curDate.getHours() < afterHour ||
          (curDate.getHours() === afterHour && curDate.getMinutes() < afterMinute)
        ) {
          sendMessage("logger", {
            msg: `Auto-refreshing user information paused since current time is before the allowed refresh time.`,
          }).catch();
          return;
        }

        metadataStore = (await extStorage.getItem("metadata"))!;
        const lastFlushDateFormat = format(metadataStore.lastUserInfoAutoFlushAt, "yyyy-MM-dd");

        if (curDateFormat === lastFlushDateFormat) {
          const nextFlushTime = metadataStore.lastUserInfoAutoFlushAt + interval * 60 * 60 * 1000;
          if (curDate.getTime() < nextFlushTime) {
            sendMessage("logger", {
              msg: `Auto-refreshing user information paused since refresh interval not reached.`,
            }).catch();
            return;
          }
        }
      }

      sendMessage("logger", {
        msg: `Auto-refreshing user information at ${curDateFormat}${retryIndex > 0 ? `(Retry #${retryIndex})` : ""}`,
      }).catch();

      let processedSiteCount = 0;
      const failFlushSites: TSiteID[] = [];

      // Run serially so flushQueue concurrency remains bounded in background ticks.
      metadataStore = (await extStorage.getItem("metadata"))!;
      for (const [siteId, siteConfig] of Object.entries(metadataStore.sites)) {
        if (!siteConfig.isOffline && siteConfig.allowQueryUserInfo) {
          try {
            const thisSiteUserInfo = (await sendMessage("getSiteUserInfo", siteId)) ?? {};
            if (typeof thisSiteUserInfo[curDateFormat] === "undefined") {
              const userInfoResult = await sendMessage("getSiteUserInfoResult", siteId);
              if (userInfoResult.status !== EResultParseStatus.success) {
                failFlushSites.push(siteId);
              }
              processedSiteCount += 1;
            }
          } catch {
            failFlushSites.push(siteId);
          }
        }
      }

      sendMessage("logger", {
        msg: `Auto-refreshing user information finished, ${processedSiteCount} sites processed, ${failFlushSites.length} failed.`,
        data: { failFlushSites },
      }).catch();

      metadataStore = (await extStorage.getItem("metadata"))!;
      metadataStore.lastUserInfoAutoFlushAt = new Date().getTime();
      await extStorage.setItem("metadata", metadataStore);

      if (failFlushSites.length > 0 && retryIndex < retryMax) {
        sendMessage("logger", {
          msg: `Retrying auto-refresh for ${failFlushSites.length} failed sites in ${retryInterval} minutes (Retry #${retryIndex + 1})`,
        }).catch();
        const runAt = +curDate + retryInterval * 60 * 1000;
        await deps.scheduleTask({
          id: `${USER_INFO_RETRY_TASK_ID}:${retryIndex + 1}:${runAt}`,
          runAt,
          payload: {
            type: "userInfoRetry",
            retryIndex: retryIndex + 1,
          },
        });
      }

      // Preserve PTPP v1 semantics: upload once a full refresh succeeds or retries exhaust.
      if (shouldUploadAfterUserRefresh(failFlushSites.length, retryIndex, retryMax)) {
        const latestConfig = (await extStorage.getItem("config")) as IConfigPiniaStorageSchema | undefined;
        const autoUpload = latestConfig?.backup?.autoUploadUserData;
        if (autoUpload?.enabled) {
          if (autoUpload.serverId) {
            await deps.runBackupWithRetry(autoUpload.serverId, "userDataRefresh", 0);
          } else {
            sendMessage("logger", {
              level: "error",
              msg: "Automatic user-data upload is enabled, but no backup server is selected.",
            }).catch();
          }
        }
      }
    };
  };
}
