/**
 * Extension-owned execution journal. Persisted records contain outcomes, not
 * action inputs, credentials, approval tokens or full business responses.
 * This is not a distributed exactly-once guarantee: an interrupted external
 * write is explicitly unknown and is never automatically executed again.
 */
export type TMcpOperationStatus = "pending" | "running" | "done" | "failed" | "unknown";
export type TMcpOperationSource = "mcp" | "ai" | "ui" | "scheduler";

export interface IMcpOperationOutcome {
  status?: string;
  batchId?: string;
  success?: boolean;
  totalCount?: number;
  successCount?: number;
  duplicateCount?: number;
  failedCount?: number;
  skippedCount?: number;
}

export interface IMcpOperationError {
  code: string;
  message: string;
}

export interface IMcpOperationRecord {
  operationId: string;
  confirmationId: string;
  capability: string;
  scope: string;
  source: TMcpOperationSource;
  summary: string;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  status: TMcpOperationStatus;
  result?: IMcpOperationOutcome;
  error?: IMcpOperationError;
}

export interface IMcpOperationSnapshot {
  version: 1;
  records: IMcpOperationRecord[];
}

export interface IMcpOperationResult {
  operationId: string;
  status: TMcpOperationStatus;
  result?: IMcpOperationOutcome;
  error?: IMcpOperationError;
}

/** A deliberately narrow, export-safe projection of the operation journal. */
export interface IMcpOperationExport {
  version: 1;
  exportedAt: number;
  total: number;
  items: Array<{
    operationId: string;
    capability: string;
    source: TMcpOperationSource;
    createdAt: number;
    updatedAt: number;
    status: TMcpOperationStatus;
    result?: IMcpOperationOutcome;
    error?: IMcpOperationError;
  }>;
}

export interface IMcpOperationRequest {
  confirmationId: string;
  capability: string;
  scope?: string;
  source?: TMcpOperationSource;
  summary?: string;
  expiresAt?: number;
}

export interface IMcpCompletedOperationRequest extends Omit<IMcpOperationRequest, "confirmationId"> {
  confirmationId?: string;
  status?: TMcpOperationStatus;
  result?: IMcpOperationOutcome;
  error?: IMcpOperationError;
}

export interface McpOperationOptions {
  load: () => Promise<unknown>;
  save: (snapshot: IMcpOperationSnapshot) => Promise<void>;
  now?: () => number;
  createId?: () => string;
  maxRecords?: number;
  retentionDays?: number;
}

const statuses = new Set<TMcpOperationStatus>(["pending", "running", "done", "failed", "unknown"]);
export function parseMcpOperationStatus(value: unknown): TMcpOperationStatus | undefined {
  return typeof value === "string" && statuses.has(value as TMcpOperationStatus) ? value as TMcpOperationStatus : undefined;
}
const sources = new Set<TMcpOperationSource>(["mcp", "ai", "ui", "scheduler"]);
// `queued` is a successful acceptance of a durable background task. It is
// not the task's final business result, but reporting it as a failed
// operation would make a successfully scheduled download look rejected.
const successStates = new Set(["applied", "deleted", "executed", "success", "alreadySigned", "completed", "updated", "created", "cleared", "queued", "no_change"]);
const failedStates = new Set(["invalid", "conflict", "not_found", "failed", "notLoggedIn", "needsManual", "error", "cancelled", "canceled", "rejected", "expired"]);
const incompleteStates = new Set(["confirmation_required", "proposal", "pending", "running"]);
const countKeys = ["totalCount", "successCount", "duplicateCount", "failedCount", "skippedCount"] as const;
const errors: Record<string, string> = {
  action_failed: "操作未成功，请在对应页面核对业务状态。",
  conflict: "目标内容已变化，请重新预览并确认。",
  invalid: "操作参数未通过校验。",
  not_found: "操作目标已不存在。",
  partial_failure: "部分项目执行失败，请核对各项结果。",
  not_executed: "操作尚未执行完成，不能视为成功。",
  interrupted: "上次执行被中断，结果暂不确定；请先核对业务状态，不要直接重复执行。",
  execution_uncertain: "未能收到可靠的执行结果，请先核对业务状态。",
  storage_unavailable: "操作记录暂时无法保存；尚未执行本次操作。",
  capability_mismatch: "操作确认与实际能力不匹配，未执行。",
  cancelled: "操作已由用户取消，未执行。",
  expired: "确认已过期，操作未执行。",
  rejected: "操作未获批准，未执行。",
};

function error(code: keyof typeof errors): IMcpOperationError {
  return { code, message: errors[code] };
}

function terminalStatus(value: unknown, fallback: TMcpOperationStatus = "done"): TMcpOperationStatus {
  return value === "done" || value === "failed" || value === "unknown" ? value : fallback;
}

function safeOperationError(value: unknown): IMcpOperationError | undefined {
  const item = object(value);
  const code = typeof item?.code === "string" && Object.hasOwn(errors, item.code)
    ? item.code as keyof typeof errors
    : undefined;
  return code ? error(code) : undefined;
}

/** Summaries may contain user-provided names; strip common credential/address forms. */
export function redactOperationSummary(value: string): string {
  return value
    .replace(/https?:\/\/[^\s<>"']+/gi, "[地址已隐藏]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[凭据已隐藏]")
    .replace(/\b(?:cookie|set-cookie|authorization)\s*[:=][^\r\n]*/gi, "[凭据已隐藏]")
    .replace(/\b(?:passkey|password|passwd|token|secret|api[_-]?key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "[凭据已隐藏]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[凭据已隐藏]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[地址已隐藏]")
    .replace(/\b[A-Z]:[\\/][^\r\n"<>]*/gi, "[路径已隐藏]")
    .trim().slice(0, 300);
}

/** Keep confirmation diffs useful while stripping paths, URLs and secrets. */
export function redactOperationDiff(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return redactOperationSummary(value);
  if (depth >= 4) return undefined;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactOperationDiff(item, depth + 1));
  if (value && typeof value === "object") {
    const sensitiveField = /^(?:(?:bridge|base|download)?url|serverAddress|address|host|endpoint|folder|directories|directory|username|password|passwd|passkey|(?:bridge|access|auth|refresh)?token|secret|cookies?|authorization|api[_-]?key|encryptionKey|(?:file|save)path)$/i;
    const record = value as Record<string, unknown>;
    const privateChange = typeof record.path === "string" && record.path.split(".").some((part) => sensitiveField.test(part));
    return Object.fromEntries(Object.entries(record).slice(0, 30).flatMap(([key, item]) => {
      // Property names are normally schema fields but can also be dynamic.
      if (!/^[\w.-]{1,80}$/.test(key) || sensitiveField.test(key)) return [];
      return [[key, privateChange && /^(?:before|after|value)$/.test(key) ? "[已隐藏]" : redactOperationDiff(item, depth + 1)]];
    }));
  }
  return undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function projectOutcome(value: unknown): IMcpOperationOutcome {
  const item = object(value);
  if (typeof value === "boolean") return { success: value };
  if (!item) return {};
  const result: IMcpOperationOutcome = {};
  if (typeof item.status === "string" && (successStates.has(item.status) || failedStates.has(item.status) || incompleteStates.has(item.status))) result.status = item.status;
  // Keep the safe handle needed to poll a queued download after UI approval.
  // Do not persist arbitrary business output (including URLs and paths).
  if (result.status === "queued" && typeof item.batchId === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(item.batchId)) {
    result.batchId = item.batchId;
  }
  if (typeof item.success === "boolean") result.success = item.success;
  for (const key of countKeys) if (typeof item[key] === "number" && Number.isFinite(item[key]) && item[key] >= 0) result[key] = item[key];
  return result;
}

/** A successful transport envelope is not proof of a successful mutation. */
export function classifyMcpOperationOutcome(value: unknown): Pick<IMcpOperationResult, "status" | "result" | "error"> {
  return classifyOutcome(value);
}

function classifyOutcome(value: unknown, depth = 0): Pick<IMcpOperationResult, "status" | "result" | "error"> {
  const result = projectOutcome(value);
  if (value === true) return { status: "done", result };
  if (value === false) return { status: "failed", result, error: error("action_failed") };
  const item = object(value);
  if (!item || depth > 8) return { status: "unknown", result, error: error("execution_uncertain") };
  if (item.ok === false || item.success === false || item.error) return { status: "failed", result, error: error("action_failed") };
  if (typeof item.failedCount === "number" && item.failedCount > 0) return { status: "failed", result, error: error("partial_failure") };
  if (typeof item.status === "string" && failedStates.has(item.status)) {
    const code = item.status === "conflict" || item.status === "invalid" || item.status === "not_found" ? item.status : "action_failed";
    return { status: "failed", result, error: error(code) };
  }
  if (typeof item.status === "string" && incompleteStates.has(item.status)) return { status: "failed", result, error: error("not_executed") };
  if ("result" in item) {
    const nested = classifyOutcome(item.result, depth + 1);
    // A wrapper may label an operation "executed" while its concrete result
    // reports a remote failure. Prefer that nested outcome over the transport
    // envelope; otherwise an HTTP-success response could be audited as done.
    if (nested.status === "failed" || nested.status === "done") {
      return { ...nested, result: { ...result, ...nested.result } };
    }
    if (typeof item.status === "string" && successStates.has(item.status)) return { status: "done", result };
    return { ...nested, result: { ...result, ...nested.result } };
  }
  if (item.success === true || (typeof item.status === "string" && successStates.has(item.status))) return { status: "done", result };
  return { status: "unknown", result, error: error("execution_uncertain") };
}

function identifier(value: unknown, max = 200): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && /^[A-Za-z0-9_.:-]+$/.test(value);
}

function resultOf(record: IMcpOperationRecord): IMcpOperationResult {
  return structuredClone({ operationId: record.operationId, status: record.status, ...(record.result ? { result: record.result } : {}), ...(record.error ? { error: record.error } : {}) });
}

export class McpOperationService {
  private records: IMcpOperationRecord[] = [];
  private initialization?: Promise<void>;
  private serial: Promise<unknown> = Promise.resolve();
  private readonly inFlight = new Map<string, { capability: string; promise: Promise<IMcpOperationResult> }>();
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly maxRecords: number;
  private readonly retentionMs: number;

  constructor(private readonly options: McpOperationOptions) {
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? (() => crypto.randomUUID());
    this.maxRecords = Math.min(10_000, Math.max(1, Math.floor(options.maxRecords ?? 2_000)));
    this.retentionMs = Math.min(365, Math.max(1, options.retentionDays ?? 30)) * 86_400_000;
  }

  private prune(): void {
    const timestamp = this.now();
    for (const item of this.records) {
      if (item.status === "pending" && item.expiresAt !== undefined && item.expiresAt <= timestamp) {
        item.status = "failed";
        item.error = error("expired");
        item.updatedAt = timestamp;
      }
    }
    const active = this.records.filter((item) => item.status === "pending" || item.status === "running");
    const terminal = this.records.filter((item) => item.status !== "pending" && item.status !== "running" && item.updatedAt >= timestamp - this.retentionMs)
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(0, this.maxRecords - active.length));
    this.records = [...active, ...terminal];
  }

  private ready(): Promise<void> {
    this.initialization ??= (async () => {
      const stored = object(await this.options.load());
      if (stored?.version === 1 && Array.isArray(stored.records)) {
        for (const raw of stored.records) {
          const item = object(raw);
          if (!item || !identifier(item.operationId) || !identifier(item.confirmationId) || !identifier(item.capability) || typeof item.scope !== "string" || item.scope.length > 200 || !statuses.has(item.status as TMcpOperationStatus) || !Number.isFinite(item.createdAt) || !Number.isFinite(item.updatedAt)) continue;
          // Only a running side effect is uncertain after a restart. A pending
          // proposal never executed and cannot be confirmed any more.
          const interrupted = item.status === "running";
          const staleProposal = item.status === "pending";
          const record: IMcpOperationRecord = {
            operationId: item.operationId, confirmationId: item.confirmationId, capability: item.capability,
            scope: item.scope, source: sources.has(item.source as TMcpOperationSource) ? item.source as TMcpOperationSource : "mcp",
            summary: redactOperationSummary(typeof item.summary === "string" ? item.summary : ""),
            createdAt: item.createdAt as number, updatedAt: interrupted || staleProposal ? this.now() : item.updatedAt as number,
            status: interrupted ? "unknown" : staleProposal ? "failed" : item.status as TMcpOperationStatus,
          };
          if (typeof item.expiresAt === "number" && Number.isFinite(item.expiresAt)) record.expiresAt = item.expiresAt;
          if (item.result) record.result = projectOutcome(item.result);
          const savedError = object(item.error);
          if (interrupted) record.error = error("interrupted");
          else if (staleProposal) record.error = error("expired");
          else if (savedError && typeof savedError.code === "string" && Object.hasOwn(errors, savedError.code)) record.error = error(savedError.code);
          this.records.push(record);
        }
      }
      this.prune();
      await this.persist();
    })();
    return this.initialization;
  }

  private persist(): Promise<void> {
    return this.options.save(structuredClone({ version: 1, records: this.records }));
  }

  private transaction<T>(change: () => T): Promise<T> {
    const task = this.serial.then(async () => {
      const previous = structuredClone(this.records);
      try {
        const result = change();
        this.prune();
        await this.persist();
        return result;
      } catch (cause) {
        this.records = previous;
        throw cause;
      }
    });
    this.serial = task.catch(() => undefined);
    return task;
  }

  /**
   * Persist the proposal before a confirmation token is approved.  This makes
   * the audit trail include the requested operation even when the user later
   * cancels or lets the short-lived confirmation expire.
   */
  async recordProposal(request: IMcpOperationRequest): Promise<IMcpOperationRecord | undefined> {
    if (!identifier(request.confirmationId) || !identifier(request.capability) || (request.scope !== undefined && request.scope !== "" && !identifier(request.scope))) return undefined;
    const scope = request.scope ?? "";
    await this.ready();
    return await this.transaction(() => {
      const existing = this.records.find((item) => item.confirmationId === request.confirmationId && item.scope === scope);
      if (existing) return structuredClone(existing);
      const timestamp = this.now();
      const created: IMcpOperationRecord = {
        operationId: this.createId(),
        confirmationId: request.confirmationId,
        capability: request.capability,
        scope,
        source: request.source ?? "mcp",
        summary: redactOperationSummary(request.summary ?? ""),
        createdAt: timestamp,
        updatedAt: timestamp,
        status: "pending",
        ...(typeof request.expiresAt === "number" && Number.isFinite(request.expiresAt) ? { expiresAt: request.expiresAt } : {}),
      };
      this.records.push(created);
      return structuredClone(created);
    });
  }

  /**
   * Record an operation whose caller already performed the user-facing
   * confirmation.  The options UI uses this for commands reached through a
   * normal dialog, while MCP actions continue to use proposal/execute so the
   * one-time bridge token remains authoritative.
   */
  async recordCompleted(request: IMcpCompletedOperationRequest): Promise<IMcpOperationRecord | undefined> {
    if (!identifier(request.capability) || (request.scope !== undefined && request.scope !== "" && !identifier(request.scope))) return undefined;
    await this.ready();
    return await this.transaction(() => {
      const timestamp = this.now();
      const savedError = safeOperationError(request.error);
      const status = terminalStatus(request.status, savedError ? "failed" : "done");
      const record: IMcpOperationRecord = {
        operationId: this.createId(),
        confirmationId: request.confirmationId && identifier(request.confirmationId) ? request.confirmationId : this.createId(),
        capability: request.capability,
        scope: request.scope ?? "",
        source: request.source ?? "ui",
        summary: redactOperationSummary(request.summary ?? ""),
        createdAt: timestamp,
        updatedAt: timestamp,
        status,
        ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
        ...(request.result ? { result: projectOutcome(request.result) } : {}),
        ...(savedError ? { error: savedError } : {}),
      };
      this.records.push(record);
      return structuredClone(record);
    });
  }

  /** Mark a still-pending proposal as cancelled, expired, or rejected. */
  async decide(confirmationId: string, decision: "cancelled" | "expired" | "rejected", scope = ""): Promise<boolean> {
    if (!identifier(confirmationId) || !Object.hasOwn(errors, decision)) return false;
    await this.ready();
    return await this.transaction(() => {
      const record = this.records.find((item) => item.confirmationId === confirmationId && item.scope === scope);
      if (!record || record.status !== "pending") return false;
      record.status = "failed";
      record.error = error(decision);
      record.updatedAt = this.now();
      return true;
    });
  }

  /** The caller must resolve and approve the extension-owned request before run(). */
  execute(request: IMcpOperationRequest, run: () => Promise<unknown>): Promise<IMcpOperationResult> {
    if (!identifier(request.confirmationId) || !identifier(request.capability) || (request.scope !== undefined && request.scope !== "" && !identifier(request.scope))) return Promise.reject(new Error("Invalid operation identity"));
    const key = JSON.stringify([request.scope ?? "", request.confirmationId]);
    const current = this.inFlight.get(key);
    if (current) return current.capability === request.capability ? current.promise : Promise.reject(new Error("Operation capability does not match"));
    const promise = this.executeOnce(request, run);
    this.inFlight.set(key, { capability: request.capability, promise });
    void promise.finally(() => { this.inFlight.delete(key); }).catch(() => undefined);
    return promise;
  }

  private async executeOnce(request: IMcpOperationRequest, run: () => Promise<unknown>): Promise<IMcpOperationResult> {
    const scope = request.scope ?? "";
    const operationId = this.createId();
    let existing = false;
    let record: IMcpOperationRecord;
    try {
      await this.ready();
      record = await this.transaction(() => {
        const old = this.records.find((item) => item.confirmationId === request.confirmationId && item.scope === scope);
        if (old) { existing = true; return structuredClone(old); }
        const timestamp = this.now();
        const created: IMcpOperationRecord = {
          operationId, confirmationId: request.confirmationId, capability: request.capability, scope,
          source: request.source ?? "mcp", summary: redactOperationSummary(request.summary ?? ""),
          createdAt: timestamp, updatedAt: timestamp, status: "pending",
          ...(typeof request.expiresAt === "number" && Number.isFinite(request.expiresAt) ? { expiresAt: request.expiresAt } : {}),
        };
        this.records.push(created);
        return structuredClone(created);
      });
      if (record.capability !== request.capability) return { operationId: record.operationId, status: "failed", error: error("capability_mismatch") };
      // A proposal created before approval is deliberately executable once.
      // Terminal records remain idempotent and are returned without replaying
      // an external side effect.
      if (existing && record.status !== "pending") return resultOf(record);
      await this.transition(record.operationId, { status: "running" });
    } catch {
      return { operationId, status: "failed", error: error("storage_unavailable") };
    }
    let completion: Pick<IMcpOperationResult, "status" | "result" | "error">;
    try { completion = classifyMcpOperationOutcome(await run()); }
    catch { completion = { status: "unknown", error: error("execution_uncertain") }; }
    try {
      return resultOf(await this.transition(record.operationId, completion));
    } catch {
      // The persisted running marker survives. Never report success if its
      // terminal record could not be committed after the side effect.
      const uncertain = { ...record, status: "unknown" as const, error: error("execution_uncertain"), updatedAt: this.now() };
      this.records = this.records.map((item) => item.operationId === record.operationId ? uncertain : item);
      return resultOf(uncertain);
    }
  }

  private transition(operationId: string, next: Pick<IMcpOperationResult, "status" | "result" | "error">): Promise<IMcpOperationRecord> {
    return this.transaction(() => {
      const item = this.records.find((candidate) => candidate.operationId === operationId);
      if (!item) throw new Error("Operation record unavailable");
      Object.assign(item, next, { updatedAt: this.now() });
      return structuredClone(item);
    });
  }

  async get(operationId: string, scope?: string): Promise<IMcpOperationRecord | undefined> {
    await this.ready();
    await this.serial;
    const before = this.records.length;
    this.prune();
    if (before !== this.records.length) await this.persist();
    const item = this.records.find((candidate) => candidate.operationId === operationId && (scope === undefined || candidate.scope === scope));
    return item ? structuredClone(item) : undefined;
  }

  async list(options: { scope?: string; status?: TMcpOperationStatus; offset?: number; limit?: number } = {}): Promise<{ items: IMcpOperationRecord[]; total: number; offset: number; limit: number }> {
    await this.ready();
    await this.serial;
    const before = this.records.length;
    this.prune();
    if (before !== this.records.length) await this.persist();
    const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset!)) : 0;
    const limit = Number.isFinite(options.limit) ? Math.min(100, Math.max(1, Math.floor(options.limit!))) : 30;
    const records = this.records
      .filter((item) => (options.scope === undefined || item.scope === options.scope) && (!options.status || item.status === options.status))
      .sort((a, b) => b.createdAt - a.createdAt);
    return { items: structuredClone(records.slice(offset, offset + limit)), total: records.length, offset, limit };
  }
}

/**
 * Build a local-only export without summaries, inputs, scopes, confirmation
 * IDs or any other potentially identifying operation details.
 */
export function createMcpOperationExport(
  records: IMcpOperationRecord[],
  exportedAt = Date.now(),
): IMcpOperationExport {
  return {
    version: 1,
    exportedAt,
    total: records.length,
    items: records.map(({ operationId, capability, source, createdAt, updatedAt, status, result, error: operationError }) => {
      const safeError = safeOperationError(operationError);
      return { operationId, capability, source, createdAt, updatedAt, status,
        ...(result ? { result: projectOutcome(result) } : {}),
        ...(safeError ? { error: safeError } : {}),
      };
    }),
  };
}
