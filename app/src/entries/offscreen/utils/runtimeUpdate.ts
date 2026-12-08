import { sendMessage } from "@/messages.ts";
import { RUNTIME_BUILD_CHECK_INTERVAL_MINUTES, readInstalledBuildId } from "@/shared/runtimeUpdate.ts";

// The offscreen document can outlive service worker restarts, so it checks its
// own build too. Only the service worker can reload the extension.
async function checkOffscreenBuild() {
  const installedBuildId = await readInstalledBuildId();
  if (!installedBuildId || installedBuildId === __BUILD_ID__) return;
  await sendMessage("checkRuntimeBuild", { runningBuildId: __BUILD_ID__ }).catch(() => undefined);
}

setTimeout(() => void checkOffscreenBuild(), 30_000);
setInterval(() => void checkOffscreenBuild(), RUNTIME_BUILD_CHECK_INTERVAL_MINUTES * 60_000);
