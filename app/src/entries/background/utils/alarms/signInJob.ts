import { extStorage } from "@/storage.ts";
import { sendMessage } from "@/messages.ts";
import { sanitizeDownloadErrorMessage } from "@/shared/downloadError.ts";
import { canRunSiteSignIn } from "@/shared/siteSignIn.ts";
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
