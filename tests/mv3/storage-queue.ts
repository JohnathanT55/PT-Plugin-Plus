import assert from "node:assert/strict";
import { createPinia, defineStore } from "pinia";

import { applyStoragePatchOps, createKeyedAsyncQueue } from "../../app/src/entries/shared/storagePatch.ts";
import { piniaWebExtPersistencePlugin } from "../../app/src/extends/pinia/webExtPersistence.ts";

// 1. Structured path patch operations preserve sibling keys and reject prototype pollution
const baseState = {
  sites: { pttime: { allowSearch: true } },
  lastUserInfo: { existing: { uploaded: 100 } },
  backupServers: { bak1: { enabled: true, retention: 3 } },
  snapshots: { snap1: { name: "old" }, snap2: { name: "keep" } },
};

const patched = applyStoragePatchOps(baseState, [
  { op: "set", path: ["lastUserInfo", "cyanbug"], value: { uploaded: 200 } },
  { op: "merge", path: ["backupServers", "bak1"], value: { retention: 5, lastStatus: "ok" } },
  { op: "delete", path: ["snapshots", "snap1"] },
  { op: "delete", path: ["missing", "branch", "leaf"] },
]);

assert.deepEqual(patched.sites, { pttime: { allowSearch: true } });
assert.deepEqual(patched.lastUserInfo, { existing: { uploaded: 100 }, cyanbug: { uploaded: 200 } });
assert.deepEqual(patched.backupServers, { bak1: { enabled: true, retention: 5, lastStatus: "ok" } });
assert.deepEqual(patched.snapshots, { snap2: { name: "keep" } });
assert.equal((baseState.lastUserInfo as Record<string, unknown>).cyanbug, undefined, "input state is never mutated");

for (const dangerous of [["__proto__", "polluted"], ["sites", "constructor"], ["a", "prototype", "b"], []]) {
  assert.throws(() => applyStoragePatchOps(baseState, [{ op: "set", path: dangerous, value: 1 }]));
}

// 2. Per-key async queue preserves FIFO order on same key, runs different keys concurrently, and recovers after rejection
const queue = createKeyedAsyncQueue();
const events: string[] = [];
const delayed = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const sameKeyResults = await Promise.allSettled([
  queue.enqueue("metadata", async () => {
    events.push("m1-start");
    await delayed(25);
    events.push("m1-end");
    return 1;
  }),
  queue.enqueue("metadata", async () => {
    events.push("m2-fail");
    throw new Error("boom");
  }),
  queue.enqueue("metadata", async () => {
    events.push("m3-ok");
    return 3;
  }),
  queue.enqueue("userInfo", async () => {
    events.push("u1-parallel");
    return "u1";
  }),
]);

assert.equal(sameKeyResults[0].status, "fulfilled");
assert.equal(sameKeyResults[1].status, "rejected");
assert.equal(sameKeyResults[2].status, "fulfilled");
assert.equal(sameKeyResults[3].status, "fulfilled");
assert.deepEqual(events.slice(0, 2), ["m1-start", "u1-parallel"]);
assert.deepEqual(
  events.filter((item) => item.startsWith("m")),
  ["m1-start", "m1-end", "m2-fail", "m3-ok"],
);

// 3. Concurrent atomic metadata patches preserve every writer's update (zero lost updates)
const mockStorage: Record<string, Record<string, unknown>> = {
  metadata: {
    sites: { pttime: { allowSearch: true } },
    lastUserInfo: {},
    siteSignIns: {},
    backupServers: { bak1: { name: "WebDAV" } },
    lastUserInfoAutoFlushAt: 0,
  },
};

const patchSerialized = (key: string, ops: Parameters<typeof applyStoragePatchOps>[1]) =>
  queue.enqueue(key, async () => {
    const snapshot = structuredClone(mockStorage[key]);
    await delayed(5);
    mockStorage[key] = applyStoragePatchOps(snapshot, ops);
    return mockStorage[key];
  });

await Promise.all([
  patchSerialized("metadata", [{ op: "set", path: ["lastUserInfo", "pttime"], value: { uploaded: 12345 } }]),
  patchSerialized("metadata", [{ op: "set", path: ["siteSignIns", "pttime"], value: { status: "success" } }]),
  patchSerialized("metadata", [{ op: "merge", path: ["backupServers", "bak1"], value: { lastBackupAt: 999 } }]),
  patchSerialized("metadata", [{ op: "set", path: ["lastUserInfoAutoFlushAt"], value: 8888 }]),
]);

assert.deepEqual(mockStorage.metadata.lastUserInfo, { pttime: { uploaded: 12345 } });
assert.deepEqual(mockStorage.metadata.siteSignIns, { pttime: { status: "success" } });
assert.deepEqual(mockStorage.metadata.backupServers, { bak1: { name: "WebDAV", lastBackupAt: 999 } });
assert.equal(mockStorage.metadata.lastUserInfoAutoFlushAt, 8888);

// 4. Serialized Pinia $save queues overlapping saves cleanly without stale-baseline false conflicts
const piniaStoreMap = new Map<string, unknown>();
const listeners = new Set<(changes: Record<string, chrome.storage.StorageChange>, area: string) => void>();
let pauseNextSet = false;
let releaseNextSet: (() => void) | undefined;

(globalThis as any).chrome = {
  storage: {
    local: {
      async get(key: string) {
        return { [key]: structuredClone(piniaStoreMap.get(key)) };
      },
      async set(values: Record<string, unknown>) {
        if (pauseNextSet) {
          pauseNextSet = false;
          await new Promise<void>((resolve) => {
            releaseNextSet = resolve;
          });
        }
        for (const [k, v] of Object.entries(values)) {
          const oldValue = structuredClone(piniaStoreMap.get(k));
          piniaStoreMap.set(k, structuredClone(v));
          const change = { oldValue, newValue: structuredClone(v) } as chrome.storage.StorageChange;
          for (const listener of [...listeners]) listener({ [k]: change }, "local");
        }
      },
    },
    onChanged: {
      addListener(fn: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void) {
        listeners.add(fn);
      },
      removeListener(fn: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void) {
        listeners.delete(fn);
      },
    },
  },
};

const useSerializedStore = defineStore("storageQueueTest", {
  persistWebExt: { writeDefaultState: true },
  state: () => ({ a: "init", b: "init" }),
});
const pinia = createPinia();
(pinia as any)._p.push(piniaWebExtPersistencePlugin);
const store = useSerializedStore(pinia);
await store.$onReady();

pauseNextSet = true;
store.a = "first";
const saveOne = store.$save();
await delayed(5);
store.b = "second";
const saveTwo = store.$save();
releaseNextSet?.();
await Promise.all([saveOne, saveTwo]);
assert.deepEqual(piniaStoreMap.get("storageQueueTest"), { a: "first", b: "second" });
store.$dispose();

console.log("Storage write serialization & atomic patch RPC tests passed.");
