import { ref } from "vue";

import { sendMessage } from "@/messages.ts";
import type { IAiAssistRequest } from "@/shared/aiAssistant.ts";
import type { IMcpPageState, TMcpPageName } from "@/shared/mcpBridge.ts";

const pageInstanceIds = new Map<string, string>();

function instanceIdFor(key: string): string {
  let value = pageInstanceIds.get(key);
  if (!value) {
    value = crypto.randomUUID();
    pageInstanceIds.set(key, value);
  }
  return value;
}

export interface IAiPageContext {
  context?: IAiAssistRequest["context"];
  suggestions?: string[];
}

export const activeAiPageKey = ref("");
export const activeAiPageContext = ref<IAiPageContext>({});

export function setAiPageContext(key: string, value: IAiPageContext) {
  activeAiPageKey.value = key;
  const page = key === "SearchEntity" ? "search" : key === "MyData" ? "my-data" : undefined;
  const pageInstanceId = page ? instanceIdFor(key) : undefined;
  activeAiPageContext.value = page
    ? {
        ...value,
        context: {
          ...value.context,
          page,
          pageInstanceId,
        },
      }
    : value;
  if (key === "SearchEntity" || key === "MyData") {
    void sendMessage("setMcpPageContext", {
      page: page!,
      instanceId: pageInstanceId,
      context: activeAiPageContext.value.context,
    }).catch(() => undefined);
  }
}

export function clearAiPageContext(key: string) {
  if (activeAiPageKey.value !== key) return;
  activeAiPageKey.value = "";
  activeAiPageContext.value = {};
  if (key === "SearchEntity" || key === "MyData") {
    void sendMessage("setMcpPageContext", {
      page: key === "SearchEntity" ? "search" : "my-data",
      instanceId: instanceIdFor(key),
    }).catch(() => undefined);
  }
}

export function setMcpPageState(page: Exclude<TMcpPageName, "search" | "my-data">, state: IMcpPageState) {
  void sendMessage("setMcpPageContext", { page, instanceId: instanceIdFor(page), state }).catch(() => undefined);
}

export function clearMcpPageState(page: Exclude<TMcpPageName, "search" | "my-data">) {
  void sendMessage("setMcpPageContext", { page, instanceId: instanceIdFor(page) }).catch(() => undefined);
}
