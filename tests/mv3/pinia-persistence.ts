import assert from "node:assert/strict";

import { mergeStorageSnapshots, replaceStateSnapshot } from "../../app/src/extends/pinia/storageMerge.ts";

const base = {
  theme: "light",
  search: { concurrency: 3, hidden: true },
  removed: { stale: true },
};

const remoteDeletion = mergeStorageSnapshots(base, base, {
  theme: "light",
  search: { concurrency: 3, hidden: true },
});
assert.deepEqual(remoteDeletion.value, {
  theme: "light",
  search: { concurrency: 3, hidden: true },
});
assert.deepEqual(remoteDeletion.conflicts, []);

const differentFields = mergeStorageSnapshots(
  base,
  { ...base, theme: "dark" },
  { ...base, search: { concurrency: 5, hidden: true } },
);
assert.equal((differentFields.value as any).theme, "dark");
assert.equal((differentFields.value as any).search.concurrency, 5);
assert.deepEqual(differentFields.conflicts, []);

const sameField = mergeStorageSnapshots(
  base,
  { ...base, theme: "dark" },
  { ...base, theme: "auto" },
);
assert.equal((sameField.value as any).theme, "dark");
assert.deepEqual(sameField.conflicts, ["theme"]);

const shapeConflict = mergeStorageSnapshots(
  { search: { concurrency: 3 } },
  { search: "local" },
  { search: "remote" },
);
assert.equal((shapeConflict.value as any).search, "local");
assert.deepEqual(shapeConflict.conflicts, ["search"]);

const deleteVsRemoteEdit = mergeStorageSnapshots(
  base,
  { ...base, search: { concurrency: 3 } },
  { ...base, search: { concurrency: 5, hidden: true } },
);
assert.deepEqual((deleteVsRemoteEdit.value as any).search, { concurrency: 5 });
assert.deepEqual(deleteVsRemoteEdit.conflicts, []);

const target: Record<string, unknown> = { old: true, nested: { stale: true } };
replaceStateSnapshot(target, { nested: { fresh: true }, next: 1 });
assert.deepEqual(target, { nested: { fresh: true }, next: 1 });

console.log("Pinia storage merge tests passed: deletion sync, disjoint edits, conflicts and exact replacement.");
