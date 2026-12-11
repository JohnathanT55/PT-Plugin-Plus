import type { TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMcpUserDataRefreshProgress } from "@/shared/mcpUserDataRefreshProgress.ts";
import { opsReadDefinitions, registerOpsReadHandlers } from "./mcpBusiness/opsRead.ts";
import {
  type IMcpBusinessRegistry,
  type TMcpHandler,
  type TMcpMessage,
  toBusinessDescriptor,
} from "./mcpBusiness/schemas.ts";
import { registerSignInHandlers, signInDefinitions } from "./mcpBusiness/signIn.ts";
import { registerUserDataHandlers, userDataDefinitions } from "./mcpBusiness/userData.ts";

export type { IMcpBusinessRegistry, TMcpMessage };

export function createMcpBusinessCapabilities(
  sendMessage: TMcpMessage,
  onRefreshProgress?: (progress: IMcpUserDataRefreshProgress) => void,
): IMcpBusinessRegistry {
  const descriptors = [...userDataDefinitions, ...signInDefinitions, ...opsReadDefinitions].map(toBusinessDescriptor);
  const handlers = new Map<TMcpCapabilityName, TMcpHandler>();

  registerUserDataHandlers(handlers, sendMessage, onRefreshProgress);
  registerSignInHandlers(handlers, sendMessage);
  registerOpsReadHandlers(handlers, sendMessage);

  return { descriptors, handlers };
}
