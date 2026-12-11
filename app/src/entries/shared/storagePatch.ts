export type TStoragePatchOp =
  | { op: "set"; path: readonly string[]; value: unknown }
  | { op: "merge"; path: readonly string[]; value: Record<string, unknown> }
  | { op: "delete"; path: readonly string[] };

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function cloneStorageValue<T>(value: T): T {
  if (value === undefined) return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

function validatePatchPath(path: readonly string[]): void {
  if (!Array.isArray(path) || path.length === 0) {
    throw new Error("Storage patch path must be a non-empty array");
  }
  for (const segment of path) {
    if (typeof segment !== "string" || segment.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new Error(`Invalid storage patch path segment: ${String(segment)}`);
    }
  }
}

/**
 * Apply dot-free structured path mutations to a cloned extension storage object
 * so concurrent offscreen/background writers do not clobber unrelated branches.
 */
export function applyStoragePatchOps<T extends Record<string, unknown>>(
  current: T | undefined,
  ops: readonly TStoragePatchOp[],
): T {
  const root: Record<string, unknown> = isPlainRecord(current) ? cloneStorageValue(current) : {};

  for (const op of ops) {
    validatePatchPath(op.path);
    const parents = op.path.slice(0, -1);
    const leaf = op.path[op.path.length - 1]!;

    if (op.op === "delete") {
      let cursor: Record<string, unknown> | undefined = root;
      for (const segment of parents) {
        const next: unknown = cursor[segment];
        if (!isPlainRecord(next)) {
          cursor = undefined;
          break;
        }
        cursor = next;
      }
      if (cursor) {
        delete cursor[leaf];
      }
      continue;
    }

    let cursor: Record<string, unknown> = root;
    for (const segment of parents) {
      const next: unknown = cursor[segment];
      if (!isPlainRecord(next)) {
        cursor[segment] = {};
      }
      cursor = cursor[segment] as Record<string, unknown>;
    }

    if (op.op === "set") {
      cursor[leaf] = cloneStorageValue(op.value);
      continue;
    }

    if (!isPlainRecord(op.value)) {
      throw new Error(`Storage merge op requires a plain object value at ${op.path.join(".")}`);
    }
    const existing = cursor[leaf];
    cursor[leaf] = {
      ...(isPlainRecord(existing) ? existing : {}),
      ...cloneStorageValue(op.value),
    };
  }

  return root as T;
}

/**
 * Per-key async FIFO queue that keeps storage mutations on the same storage
 * key strictly ordered without stalling unrelated keys or poisoning on error.
 */
export function createKeyedAsyncQueue() {
  const tails = new Map<string, Promise<void>>();

  return {
    enqueue<R>(key: string, task: () => Promise<R>): Promise<R> {
      const previous = tails.get(key) ?? Promise.resolve();
      const run = previous.then(task);
      const settled = run.then(
        () => undefined,
        () => undefined,
      );
      tails.set(key, settled);
      void settled.finally(() => {
        if (tails.get(key) === settled) {
          tails.delete(key);
        }
      });
      return run;
    },
  };
}
