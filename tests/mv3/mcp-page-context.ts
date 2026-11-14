import assert from "node:assert/strict";

import { createMcpPageContextLifecycle } from "../../app/src/entries/options/utils/mcpPageContextLifecycle.ts";

const delivered: string[] = [];
const lifecycle = createMcpPageContextLifecycle(async (message: string) => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  delivered.push(message);
});

// Reproduce route replacement: old unmount clear is queued after a new set.
lifecycle.set("old-context");
lifecycle.clear("clear-old");
lifecycle.set("new-context");
await new Promise((resolve) => setTimeout(resolve, 20));
assert.deepEqual(delivered, ["old-context", "new-context"], "stale clear cannot delete replacement context");

const replacement: string[] = [];
const oldSession = createMcpPageContextLifecycle(async (message: string) => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  replacement.push(`old:${message}`);
});
const newSession = createMcpPageContextLifecycle(async (message: string) => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  replacement.push(`new:${message}`);
});
// A replacement may mount before the old component's unmount callback runs;
// distinct sessions target distinct instance IDs, so the old clear is harmless.
newSession.set("instance-2");
oldSession.clear("instance-1");
await new Promise((resolve) => setTimeout(resolve, 20));
assert.deepEqual(replacement, ["new:instance-2", "old:instance-1"], "old clear targets only the old registration");

const removed: string[] = [];
const stable = createMcpPageContextLifecycle((message: string) => {
  removed.push(message);
});
stable.set("context");
stable.clear("clear");
await new Promise((resolve) => setTimeout(resolve, 0));
assert.deepEqual(removed, ["context", "clear"], "unmount without replacement still clears context");

const perTarget: string[] = [];
const scoped = createMcpPageContextLifecycle(
  (message: { page: string; action: string }) => {
    perTarget.push(`${message.page}:${message.action}`);
  },
  (message) => message.page,
);
scoped.clear({ page: "search", action: "clear-old" });
scoped.set({ page: "my-data", action: "set" });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.deepEqual(
  perTarget,
  ["search:clear-old", "my-data:set"],
  "a page update does not suppress an unrelated page clear",
);

console.log("MCP page-context lifecycle race tests passed.");
