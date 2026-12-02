import { ref } from "vue";

import { sendMessage } from "@/messages.ts";
import type { IAiAssistRequest } from "@/shared/aiAssistant.ts";
import type { IMcpPageState, TMcpPageName } from "@/shared/mcpBridge.ts";
import { createMcpPageContextLifecycle } from "./mcpPageContextLifecycle.ts";

const pageContextLifecycle = createMcpPageContextLifecycle((message: Parameters<typeof sendMessage>[1]) =>
  sendMessage("setMcpPageContext", message),
  (message) => {
    const value = message as { page?: unknown; instanceId?: unknown };
    return `${String(value.page ?? "")}::${String(value.instanceId ?? "")}`;
  },
);
const pageStateInstanceIds = new Map<string, string>();
function pageStateInstanceId(page: string): string {
  let value = pageStateInstanceIds.get(page);
  if (!value) {
    value = crypto.randomUUID();
    pageStateInstanceIds.set(page, value);
  }
  return value;
}

export interface IAiPageContext {
  context?: IAiAssistRequest["context"];
  suggestions?: string[];
}

export const activeAiPageKey = ref("");
export const activeAiPageContext = ref<IAiPageContext>({});

const activeAiPageSessions = new Map<string, string>();

export function createAiPageContextSession(key: string) {
  const sessionId = crypto.randomUUID();
  const page = key === "SearchEntity" ? "search" : key === "MyData" ? "my-data" : undefined;
  const instanceId = page ? sessionId : undefined;
  return {
    instanceId,
    setState(state: IMcpPageState) {
      if (page) void pageContextLifecycle.set({ page, instanceId, state });
    },
    set(value: IAiPageContext, state?: IMcpPageState) {
      activeAiPageKey.value = key;
      activeAiPageContext.value = page
        ? { ...value, context: { ...value.context, page, pageInstanceId: instanceId } }
        : value;
      if (page) {
        activeAiPageSessions.set(key, sessionId);
        void pageContextLifecycle.set({ page, instanceId, context: activeAiPageContext.value.context, state });
      }
    },
    clear() {
      if (activeAiPageSessions.get(key) === sessionId) {
        activeAiPageSessions.delete(key);
        if (activeAiPageKey.value === key) {
          activeAiPageKey.value = "";
          activeAiPageContext.value = {};
        }
      }
      if (page) void pageContextLifecycle.clear({ page, instanceId });
    },
  };
}

export function setAiPageContext(key: string, value: IAiPageContext) {
  let session = legacySessions.get(key);
  if (!session) {
    session = createAiPageContextSession(key);
    legacySessions.set(key, session);
  }
  session.set(value);
}

export function clearAiPageContext(key: string) {
  legacySessions.get(key)?.clear();
  legacySessions.delete(key);
}

const legacySessions = new Map<string, ReturnType<typeof createAiPageContextSession>>();

export function setMcpPageState(page: TMcpPageName, state: IMcpPageState) {
  void pageContextLifecycle.set({ page, instanceId: pageStateInstanceId(page), state });
}

export function clearMcpPageState(page: TMcpPageName) {
  const instanceId = pageStateInstanceIds.get(page);
  if (!instanceId) return;
  pageStateInstanceIds.delete(page);
  void pageContextLifecycle.clear({ page, instanceId });
}
