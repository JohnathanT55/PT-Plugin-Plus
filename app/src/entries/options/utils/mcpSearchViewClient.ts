import type { IMcpPageState } from "@/shared/mcpPageState.ts";
import type { SearchFilters } from "@/shared/searchView.ts";
import {
  MCP_SEARCH_VIEW_PORT,
  type IMcpSearchViewApplyMessage,
  type IMcpSearchViewPatch,
  type McpSearchViewUpdate,
} from "@/shared/mcpSearchView.ts";

export function createMcpSearchViewClient(
  instanceId: string | undefined,
  apply: (
    patch: IMcpSearchViewPatch,
    expectedJobId?: string,
  ) => IMcpPageState | undefined | Promise<IMcpPageState | undefined>,
) {
  let port: chrome.runtime.Port | undefined;
  let state: IMcpPageState | undefined;
  let filters: SearchFilters | undefined;
  let disposed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;

  function post(active: chrome.runtime.Port, message: McpSearchViewUpdate) {
    try {
      active.postMessage(message);
    } catch {
      // An extension reload or detached page can close a channel in flight.
    }
  }

  function scheduleReconnect() {
    if (disposed || reconnectTimer !== undefined) return;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(retries++, 6));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  }

  function connect() {
    if (disposed || port || !state || !instanceId) return;
    try {
      const active = chrome.runtime.connect({ name: MCP_SEARCH_VIEW_PORT });
      port = active;
      active.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (port !== active) return;
        port = undefined;
        scheduleReconnect();
      });
      active.onMessage.addListener((message: IMcpSearchViewApplyMessage) => {
        if (disposed || port !== active || message?.kind !== "apply") return;
        retries = 0;
        void Promise.resolve()
          .then(() => {
            return !disposed && port === active ? apply(message.patch, message.jobId) : undefined;
          })
          .catch(() => undefined)
          .then((state) => {
            if (!disposed && port === active) post(active, { kind: "applied", requestId: message.requestId, state });
          });
      });
      post(active, { kind: "state", instanceId, state, filters });
    } catch {
      scheduleReconnect();
    }
  }

  return {
    publishState(value: IMcpPageState, activeFilters?: SearchFilters) {
      if (disposed || !instanceId) return;
      state = value;
      filters = activeFilters ? (JSON.parse(JSON.stringify(activeFilters)) as SearchFilters) : undefined;
      if (port) post(port, { kind: "state", instanceId, state, filters });
      else if (reconnectTimer === undefined) connect();
    },
    dispose() {
      disposed = true;
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      port?.disconnect();
      port = undefined;
    },
  };
}
