import { onMessage, sendMessage } from "@/messages.ts";
import type { IConfigPiniaStorageSchema } from "@/shared/types.ts";
import type { IMcpBridgeStatus, IMcpPageContextRegistration } from "@/shared/mcpBridge.ts";
import { pageContextKey } from "@/shared/mcpPageState.ts";

type McpBridgeModule = typeof import("./mcpBridge.ts");

const MAX_BUFFERED_PAGE_CONTEXTS = 32;

let bridgePromise: Promise<McpBridgeModule> | null = null;
let mcpEnabledCache = false;
const bufferedPageContexts = new Map<string, IMcpPageContextRegistration>();

async function readMcpConfig(): Promise<IConfigPiniaStorageSchema | undefined> {
  return (await sendMessage("getExtStorage", "config")) as IConfigPiniaStorageSchema | undefined;
}

function bufferPageContext(data: IMcpPageContextRegistration): void {
  const instanceId =
    typeof data.instanceId === "string" && data.instanceId.trim() ? data.instanceId.trim().slice(0, 160) : "legacy";
  const key = pageContextKey(data.page, instanceId);
  if (data.context || data.state) {
    const prev = bufferedPageContexts.get(key);
    const merged: IMcpPageContextRegistration = {
      page: data.page,
      instanceId,
      context: data.context !== undefined ? data.context : prev?.context,
      state: data.state !== undefined ? data.state : prev?.state,
    };
    if (merged.context || merged.state) {
      bufferedPageContexts.delete(key);
      bufferedPageContexts.set(key, merged);
      while (bufferedPageContexts.size > MAX_BUFFERED_PAGE_CONTEXTS) {
        const oldestKey = bufferedPageContexts.keys().next().value;
        if (!oldestKey) break;
        bufferedPageContexts.delete(oldestKey);
      }
    } else {
      bufferedPageContexts.delete(key);
    }
  } else {
    bufferedPageContexts.delete(key);
  }
}

function loadBridge(): Promise<McpBridgeModule> {
  bridgePromise ??= import("./mcpBridge.ts").then(async (mod) => {
    if (bufferedPageContexts.size > 0) {
      const pending = [...bufferedPageContexts.values()];
      bufferedPageContexts.clear();
      for (const item of pending) {
        await mod.mcpBridgeRuntime.setPageContext(item);
      }
    }
    return mod;
  });
  return bridgePromise;
}

onMessage("stageMcpLocalReference", async ({ data }) =>
  (await loadBridge()).mcpBridgeRuntime.stageLocalReference(data),
);
onMessage("releaseMcpLocalReference", async ({ data }) =>
  (await loadBridge()).mcpBridgeRuntime.releaseLocalReference(data),
);
onMessage("runAiAssistant", async ({ data }) => (await loadBridge()).mcpBridgeRuntime.runAiAssistant(data));
onMessage("confirmMcpAction", async ({ data }) => (await loadBridge()).mcpBridgeRuntime.confirmAction(data));
onMessage("cancelMcpAction", async ({ data }) => {
  if (!bridgePromise) return false;
  return await (await bridgePromise).mcpBridgeRuntime.cancelAction(data);
});
onMessage("getMcpPendingConfirmations", async () => {
  if (!bridgePromise) return [];
  return await (await bridgePromise).mcpBridgeRuntime.getPendingConfirmations();
});
onMessage("getMcpOperations", async ({ data }) => (await loadBridge()).mcpBridgeRuntime.getOperations(data));
onMessage("getMcpBridgeStatus", async (): Promise<IMcpBridgeStatus> => {
  if (!bridgePromise) {
    const config = await readMcpConfig();
    mcpEnabledCache = config?.mcp?.enabled === true;
    if (!mcpEnabledCache) {
      return {
        enabled: false,
        connected: false,
        status: "disabled",
        capabilities: [],
      };
    }
  }
  return await (await loadBridge()).mcpBridgeRuntime.getBridgeStatus();
});
onMessage("testMcpBridge", async () => await (await loadBridge()).mcpBridgeRuntime.testBridge());
onMessage("syncMcpBridgeConfig", async () => {
  const config = await readMcpConfig();
  mcpEnabledCache = config?.mcp?.enabled === true;
  if (!mcpEnabledCache && !bridgePromise) return;
  await (await loadBridge()).mcpBridgeRuntime.syncSessionConfig();
});
onMessage("setMcpPageContext", async ({ data }) => {
  if (bridgePromise || mcpEnabledCache) {
    await (await loadBridge()).mcpBridgeRuntime.setPageContext(data);
    return;
  }
  bufferPageContext(data);
});
onMessage("consumeMcpSearchPresentation", async ({ data }) => {
  if (!bridgePromise) return { status: "expired" as const };
  return await (await bridgePromise).mcpBridgeRuntime.consumeSearchPresentation(data);
});
onMessage("clearMcpSearchViewFilter", async ({ data }) => {
  if (!bridgePromise) return false;
  return await (await bridgePromise).mcpBridgeRuntime.clearSearchViewFilter(data);
});

// Clear stale batch progress indicator and inspect config once without loading MCP when disabled.
void sendMessage("setMcpUserDataRefreshProgress", null).catch(() => undefined);
void readMcpConfig()
  .then((config) => {
    mcpEnabledCache = config?.mcp?.enabled === true;
    if (mcpEnabledCache) {
      return loadBridge().then((mod) => mod.mcpBridgeRuntime.syncSessionConfig());
    }
    return undefined;
  })
  .catch(() => undefined);
