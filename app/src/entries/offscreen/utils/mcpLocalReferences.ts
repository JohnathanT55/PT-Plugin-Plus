import { mcpReferenceKinds, type IMcpLocalReference, type TMcpReferenceKind } from "@/shared/mcpLocalReferences.ts";

interface StoredReference extends IMcpLocalReference { value: unknown; bytes: number }
/** Not persisted, not included in backups, and never sent to a model. */
export class McpLocalReferenceStore {
  private readonly values = new Map<string, StoredReference>();
  constructor(private readonly now = Date.now, private readonly maxBytes = 128 * 1024 * 1024, private readonly maxEntries = 32) {}
  private prune() {
    for (const [ref, entry] of this.values) if (entry.expiresAt <= this.now()) this.values.delete(ref);
  }
  put(kind: TMcpReferenceKind, value: unknown, options: { targetId?: string; ttlMs?: number } = {}): IMcpLocalReference {
    this.prune();
    if (!mcpReferenceKinds.includes(kind)) throw new Error("Unsupported reference kind");
    if (options.targetId !== undefined && (!/^[\w.:-]{1,240}$/.test(options.targetId))) throw new Error("Invalid reference target");
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("Reference data must be serializable");
    const bytes = new TextEncoder().encode(serialized).byteLength;
    if (bytes > this.maxBytes || [...this.values.values()].reduce((sum, entry) => sum + entry.bytes, bytes) > this.maxBytes || this.values.size >= this.maxEntries) {
      throw new Error("Local reference capacity reached; release an unused reference first");
    }
    const createdAt = this.now();
    const entry: StoredReference = { ref: crypto.randomUUID(), kind, createdAt, expiresAt: createdAt + Math.min(30 * 60_000, Math.max(1000, options.ttlMs ?? 10 * 60_000)), ...(options.targetId ? { targetId: options.targetId } : {}), bytes, value: JSON.parse(serialized) };
    this.values.set(entry.ref, entry);
    return this.describe(entry);
  }
  get<T = unknown>(ref: string, kind: TMcpReferenceKind, targetId?: string): T {
    this.prune();
    const entry = this.values.get(ref);
    if (!entry || entry.kind !== kind || (targetId !== undefined && entry.targetId !== targetId)) throw new Error("Local reference expired or does not match this operation");
    return structuredClone(entry.value) as T;
  }
  remove(ref: string): boolean { return this.values.delete(ref); }
  clear(): void { this.values.clear(); }
  list(kind?: TMcpReferenceKind): IMcpLocalReference[] {
    this.prune();
    return [...this.values.values()].filter((item) => kind === undefined || item.kind === kind).map((item) => this.describe(item));
  }
  private describe({ ref, kind, createdAt, expiresAt, targetId }: StoredReference): IMcpLocalReference {
    return { ref, kind, createdAt, expiresAt, ...(targetId ? { targetId } : {}) };
  }
}
export const mcpLocalReferences = new McpLocalReferenceStore();
