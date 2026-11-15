type JsonValue = unknown;

const missing = Symbol("missing");

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function clone<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

function same(left: unknown, right: unknown): boolean {
  if (left === missing || right === missing) return left === right;
  return JSON.stringify(left) === JSON.stringify(right);
}

interface MergeNode {
  value: JsonValue | typeof missing;
  baseline: JsonValue | typeof missing;
}

/**
 * Merge a local Pinia snapshot with the latest storage value without silently
 * overwriting a field changed by both writers. Objects merge per key; arrays
 * and scalar values are atomic fields. A conflict keeps the local value and
 * leaves the old baseline so a later save must explicitly resolve it.
 */
export function mergeStorageSnapshots(
  baseline: JsonValue,
  local: JsonValue,
  remote: JsonValue,
): { value: JsonValue; baseline: JsonValue; conflicts: string[] } {
  const conflicts: string[] = [];

  const visit = (
    base: JsonValue | typeof missing,
    current: JsonValue | typeof missing,
    latest: JsonValue | typeof missing,
    path: string,
  ): MergeNode => {
    if (same(current, base)) {
      return {
        value: latest === missing ? missing : clone(latest),
        baseline: latest === missing ? missing : clone(latest),
      };
    }
    if (same(latest, base)) {
      return {
        value: current === missing ? missing : clone(current),
        baseline: base === missing ? missing : clone(base),
      };
    }
    if (same(current, latest)) {
      return {
        value: current === missing ? missing : clone(current),
        baseline: current === missing ? missing : clone(current),
      };
    }

    const present = [base, current, latest].filter((value) => value !== missing);
    if (present.length > 0 && present.every(isRecord)) {
      const baseRecord = isRecord(base) ? base : {};
      const currentRecord = isRecord(current) ? current : {};
      const latestRecord = isRecord(latest) ? latest : {};
      const value: Record<string, unknown> = {};
      const nextBaseline: Record<string, unknown> = {};
      const keys = new Set([...Object.keys(baseRecord), ...Object.keys(currentRecord), ...Object.keys(latestRecord)]);
      for (const key of keys) {
        const child = visit(
          Object.hasOwn(baseRecord, key) ? baseRecord[key] : missing,
          Object.hasOwn(currentRecord, key) ? currentRecord[key] : missing,
          Object.hasOwn(latestRecord, key) ? latestRecord[key] : missing,
          path ? `${path}.${key}` : key,
        );
        if (child.value !== missing) value[key] = child.value;
        if (child.baseline !== missing) nextBaseline[key] = child.baseline;
      }
      return { value, baseline: nextBaseline };
    }

    conflicts.push(path || "<root>");
    return {
      value: current === missing ? missing : clone(current),
      baseline: base === missing ? missing : clone(base),
    };
  };

  const merged = visit(baseline, local, remote, "");
  return {
    value: merged.value === missing ? undefined : merged.value,
    baseline: merged.baseline === missing ? undefined : merged.baseline,
    conflicts,
  };
}

/** Replace a reactive Pinia state in place, including keys removed remotely. */
export function replaceStateSnapshot(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const key of Object.keys(target)) if (!Object.hasOwn(source, key)) delete target[key];
  for (const [key, value] of Object.entries(source)) target[key] = clone(value);
}
