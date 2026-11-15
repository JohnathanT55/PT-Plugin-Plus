import assert from "node:assert/strict";
import { createPinia, defineStore } from "pinia";

import { piniaWebExtPersistencePlugin } from "../../app/src/extends/pinia/webExtPersistence.ts";

type Listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;
const storage = new Map<string, unknown>();
const listeners = new Set<Listener>();
let failNextWrite = false;
let releaseWrite: (() => void) | undefined;
let waitForWrite = false;

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

const fakeChrome = {
  storage: {
    local: {
      async get(key: string) {
        return { [key]: clone(storage.get(key)) };
      },
      async set(values: Record<string, unknown>) {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error("simulated storage failure");
        }
        if (waitForWrite) await new Promise<void>((resolve) => (releaseWrite = resolve));
        for (const [key, value] of Object.entries(values)) {
          const oldValue = clone(storage.get(key));
          storage.set(key, clone(value));
          const change = { oldValue, newValue: clone(value) } as chrome.storage.StorageChange;
          for (const listener of [...listeners]) listener({ [key]: change }, "local");
        }
      },
    },
    onChanged: {
      addListener(listener: Listener) {
        listeners.add(listener);
      },
      removeListener(listener: Listener) {
        listeners.delete(listener);
      },
    },
  },
};
(globalThis as any).chrome = fakeChrome;

const useTestStore = defineStore("piniaPersistenceTest", {
  persistWebExt: { writeDefaultState: true },
  state: () => ({
    theme: "light",
    nested: { keep: true, stale: true },
    localOnly: "initial",
  }),
});

const pinia = createPinia();
(pinia as any)._p.push(piniaWebExtPersistencePlugin);
const store = useTestStore(pinia);
await store.$onReady();
assert.deepEqual(storage.get("piniaPersistenceTest"), {
  theme: "light",
  nested: { keep: true, stale: true },
  localOnly: "initial",
});

// A remote deletion must remove the key from the reactive state, not merely
// deep-merge a value and leave a ghost row in an already-open page.
storage.set("piniaPersistenceTest", { theme: "light", nested: { keep: true }, localOnly: "initial" });
for (const listener of [...listeners]) listener({ piniaPersistenceTest: { oldValue: undefined, newValue: clone(storage.get("piniaPersistenceTest")) } as chrome.storage.StorageChange }, "local");
assert.deepEqual(store.nested, { keep: true });

// Disjoint remote and local changes merge without losing either side.
store.theme = "dark";
storage.set("piniaPersistenceTest", { theme: "light", nested: { keep: false }, localOnly: "initial" });
for (const listener of [...listeners]) listener({ piniaPersistenceTest: { oldValue: undefined, newValue: clone(storage.get("piniaPersistenceTest")) } as chrome.storage.StorageChange }, "local");
assert.equal(store.theme, "dark");
assert.equal(store.nested.keep, false);

// A failed write must reject while the storage listener remains active.
failNextWrite = true;
await assert.rejects(() => store.$save(), /simulated storage failure/);
storage.set("piniaPersistenceTest", { theme: "remote", nested: { keep: false }, localOnly: "initial" });
for (const listener of [...listeners]) listener({ piniaPersistenceTest: { oldValue: undefined, newValue: clone(storage.get("piniaPersistenceTest")) } as chrome.storage.StorageChange }, "local");
// The same-field conflict is intentionally rejected; local dirty state wins
// and the next explicit save must resolve it.
assert.equal(store.theme, "dark");
store.theme = "remote";
await store.$save();

// Edits made while set() is pending remain in the store and are persisted by
// the next save rather than being overwritten by the acknowledged snapshot.
waitForWrite = true;
store.theme = "during-write";
const pendingSave = store.$save();
await Promise.resolve();
store.localOnly = "edited-during-write";
releaseWrite?.();
await pendingSave;
waitForWrite = false;
assert.equal(store.localOnly, "edited-during-write");
await store.$save();
assert.equal((storage.get("piniaPersistenceTest") as any).localOnly, "edited-during-write");

// Plugin cleanup must invoke Pinia's original dispose exactly once.
store.$dispose();
assert.equal(listeners.size, 0);

console.log("Pinia persistence plugin tests passed: defaults, remote deletion, merge, failed writes, in-flight edits and dispose.");
