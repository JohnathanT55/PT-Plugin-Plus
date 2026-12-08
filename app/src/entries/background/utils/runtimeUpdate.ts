import { onMessage } from "@/messages.ts";
import {
  RUNTIME_BUILD_CHECK_ALARM,
  RUNTIME_BUILD_CHECK_INTERVAL_MINUTES,
  readInstalledBuildId,
  reloadForInstalledBuild,
  reopenPagesAfterRuntimeReload,
} from "@/shared/runtimeUpdate.ts";

let checking: Promise<{ installedBuildId?: string; reloading: boolean }> | undefined;

/** Compare a running build (this worker by default) with the installed one. */
async function checkRuntimeBuild(runningBuildId: string = __BUILD_ID__) {
  if (checking) return checking;
  checking = (async () => {
    const installedBuildId = await readInstalledBuildId();
    const reloading = await reloadForInstalledBuild(runningBuildId, installedBuildId).catch(() => false);
    return { installedBuildId, reloading };
  })().finally(() => {
    checking = undefined;
  });
  return checking;
}

onMessage("checkRuntimeBuild", async ({ data }) => {
  const running = typeof data?.runningBuildId === "string" ? data.runningBuildId : __BUILD_ID__;
  const result = await checkRuntimeBuild(running);
  return { runningBuildId: __BUILD_ID__, ...result };
});

chrome.runtime.onInstalled.addListener(() => {
  reopenPagesAfterRuntimeReload().catch(() => undefined);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RUNTIME_BUILD_CHECK_ALARM) void checkRuntimeBuild();
});

chrome.alarms
  .get(RUNTIME_BUILD_CHECK_ALARM)
  .then((existing) => {
    if (existing) return undefined;
    return chrome.alarms.create(RUNTIME_BUILD_CHECK_ALARM, { periodInMinutes: RUNTIME_BUILD_CHECK_INTERVAL_MINUTES });
  })
  .catch(() => undefined);

void checkRuntimeBuild();
