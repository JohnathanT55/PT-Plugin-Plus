import { extStorage } from "@/storage.ts";
import { sendMessage } from "@/messages.ts";
import { sanitizeDownloadErrorMessage } from "@/shared/downloadError.ts";
import { canRunSiteSignIn, nextDailySignInAt, normalizeSignInDailyTime } from "@/shared/siteSignIn.ts";
import type { IConfigPiniaStorageSchema, IMetadataPiniaStorageSchema } from "@/shared/types.ts";

import { setupOffscreenDocument } from "../offscreen.ts";

const activeSiteSignIns = new Set<string>();

export async function autoSignInTick(): Promise<void> {
  const config = (await extStorage.getItem("config")) as IConfigPiniaStorageSchema | undefined;
  if (!config?.signIn?.enabled || config.signIn.paused) return;
  const metadata = (await extStorage.getItem("metadata")) as IMetadataPiniaStorageSchema | undefined;
  if (!metadata) return;
  const now = Date.now();
  const cooldownMinutes = Math.max(360, (config.signIn.intervalHours || 24) * 60);
  for (const [siteId, siteConfig] of Object.entries(metadata.sites ?? {})) {
    if (siteConfig.signInEnabled !== true || activeSiteSignIns.has(siteId)) continue;
    if (
      !canRunSiteSignIn(metadata.siteSignIns?.[siteId], {
        now,
        dailyTime: normalizeSignInDailyTime(config.signIn.dailyTime),
        cooldownMinutes,
        enabled: config.signIn.enabled,
        paused: config.signIn.paused,
      })
    ) {
      continue;
    }
    activeSiteSignIns.add(siteId);
    try {
      await setupOffscreenDocument();
      await sendMessage("runSiteSignIn", siteId);
    } catch (error) {
      sendMessage("logger", {
        level: "warn",
        msg: `Scheduled site sign-in failed: ${sanitizeDownloadErrorMessage(error)}`,
      }).catch();
    } finally {
      activeSiteSignIns.delete(siteId);
    }
  }
}

// Fire exactly at the configured daily time; the 10-minute job below only
// catches up when the browser was closed or an attempt needs a retry.
const SIGN_IN_DAILY_ALARM = "ptpp-signin-daily";

async function scheduleDailySignInAlarm(): Promise<void> {
  const config = (await extStorage.getItem("config")) as IConfigPiniaStorageSchema | undefined;
  if (!config?.signIn?.enabled || config.signIn.paused) {
    await chrome.alarms.clear(SIGN_IN_DAILY_ALARM);
    return;
  }
  const when = nextDailySignInAt(Date.now(), normalizeSignInDailyTime(config.signIn.dailyTime));
  const existing = await chrome.alarms.get(SIGN_IN_DAILY_ALARM);
  if (existing?.scheduledTime !== when) await chrome.alarms.create(SIGN_IN_DAILY_ALARM, { when });
}

export function initDailySignInAlarm(): void {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== SIGN_IN_DAILY_ALARM) return;
    autoSignInTick()
      .catch(() => undefined)
      .finally(() => void scheduleDailySignInAlarm().catch(() => undefined));
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.config) void scheduleDailySignInAlarm().catch(() => undefined);
  });

  void scheduleDailySignInAlarm().catch(() => undefined);
}
