import { redactMcpText } from "@/shared/mcpRedaction.ts";
import type { IMcpToolRequest, TMcpCapabilityName } from "@/shared/mcpBridge.ts";
import type { IMcpPendingConfirmation, McpConfirmationStore } from "./mcpConfirmation.ts";

export interface IMcpRevisionGuard<TMeta = unknown> {
  /** Expected revision captured while preparing the proposal; falls back to `read()` if omitted. */
  expectedOnPropose?: string;
  /** Read current revision before proposing (if needed) and immediately before executing. */
  read: () => Promise<string> | string;
  /** Append `{ path: "revision", before, after }` to the proposal diff array when present. */
  appendDiffEntry?: boolean;
  /** Optional revision entry suffix text when `appendDiffEntry` is true. */
  diffAfterLabel?: string;
  /** Opaque state staged alongside the proposal (e.g. a validated plan/task) and cleared on consume/prune. */
  meta?: TMeta;
  /** Optional custom predicate; defaults to `expected !== current`. */
  isConflict?: (expected: string, current: string) => boolean;
  /** Conflict response returned when a revision check fails or an expected revision is missing. */
  onConflict: (capability: TMcpCapabilityName, currentRevision: string, expectedRevision?: string) => unknown;
}

export interface IMcpGuardedMutationOptions<TResult, TMeta = unknown> {
  capability: TMcpCapabilityName;
  input: Record<string, unknown>;
  request?: IMcpToolRequest;
  summary: string;
  diff: unknown;
  /** Optional short-circuit evaluated only when no valid confirmation token was consumed. */
  beforePropose?: () => unknown | undefined;
  /** Returned instead of creating a new proposal when an explicit token failed validation/consumption. */
  onInvalidToken?: (capability: TMcpCapabilityName) => unknown;
  /** Revision guard verified between proposal creation and approved execution. */
  revision?: IMcpRevisionGuard<TMeta>;
  /** Controls proposal response shape across callers with pre-existing contracts. */
  omitDiffInResponse?: boolean;
  includeRequiresConfirmation?: boolean;
  includeProposalMetadata?: boolean;
  extraProposalFields?: Record<string, unknown>;
  /** Executed only after a one-time approval token is consumed and any revision check succeeds. */
  run: (context: {
    approved: IMcpPendingConfirmation;
    approvedRevision?: string;
    meta?: TMeta;
  }) => Promise<TResult>;
  formatSuccess?: (
    result: TResult,
    context: { capability: TMcpCapabilityName; approvedRevision?: string; meta?: TMeta },
  ) => unknown;
  formatError?: (error: unknown, capability: TMcpCapabilityName) => unknown;
  rethrowErrors?: boolean;
}

export function normalizeMutationError(error: unknown, fallback = "operation failed"): string {
  return redactMcpText(error instanceof Error ? error.message : fallback, 240);
}

interface PendingRevisionRecord {
  capability: TMcpCapabilityName;
  expected: string;
  meta?: unknown;
}

/**
 * Shared confirmation + optimistic-revision + redacted error pipeline for
 * MCP write capabilities. Keeps token binding and revision pruning in one place.
 */
export function createMcpMutationGuard(
  confirmationStore: McpConfirmationStore,
  options: { maxPendingRevisions?: number } = {},
) {
  const maxPendingRevisions = Math.min(200, Math.max(10, Math.floor(options.maxPendingRevisions ?? 100)));
  const pendingRevisions = new Map<string, PendingRevisionRecord>();

  const pruneRevisions = () => {
    if (!pendingRevisions.size) return;
    const active = new Set(confirmationStore.list().map((item) => item.confirmationId));
    for (const confirmationId of pendingRevisions.keys()) {
      if (!active.has(confirmationId)) pendingRevisions.delete(confirmationId);
    }
  };

  async function executeGuarded<TResult, TMeta = unknown>(
    opts: IMcpGuardedMutationOptions<TResult, TMeta>,
  ): Promise<unknown> {
    pruneRevisions();
    const token = typeof opts.request?.confirmationToken === "string" ? opts.request.confirmationToken : "";
    const approved = token ? confirmationStore.consume(token, opts.capability, opts.input) : undefined;

    if (!approved) {
      if (token && opts.onInvalidToken) {
        return opts.onInvalidToken(opts.capability);
      }
      if (opts.beforePropose) {
        const early = opts.beforePropose();
        if (early !== undefined) return early;
      }

      const expectedRevision = opts.revision
        ? opts.revision.expectedOnPropose !== undefined
          ? opts.revision.expectedOnPropose
          : await opts.revision.read()
        : undefined;

      const proposalDiff =
        opts.revision?.appendDiffEntry && expectedRevision !== undefined && Array.isArray(opts.diff)
          ? [...opts.diff, { path: "revision", before: expectedRevision, after: opts.revision.diffAfterLabel ?? "执行前不得变化" }]
          : opts.diff;

      const pending = confirmationStore.create(opts.capability, opts.input, opts.summary, proposalDiff);
      if (opts.revision && expectedRevision !== undefined) {
        pendingRevisions.set(pending.confirmationId, {
          capability: opts.capability,
          expected: expectedRevision,
          ...(opts.revision.meta !== undefined ? { meta: opts.revision.meta } : {}),
        });
        while (pendingRevisions.size > maxPendingRevisions) {
          const oldest = pendingRevisions.keys().next().value;
          if (!oldest) break;
          pendingRevisions.delete(oldest);
        }
      }

      return {
        status: "confirmation_required",
        confirmationId: pending.confirmationId,
        expiresAt: pending.expiresAt,
        summary: pending.summary,
        ...(opts.includeProposalMetadata ? { code: pending.code, message: pending.message } : {}),
        ...(opts.omitDiffInResponse ? {} : { diff: pending.diff }),
        ...(opts.extraProposalFields ?? {}),
        ...(opts.includeRequiresConfirmation === false ? {} : { requiresConfirmation: true }),
      };
    }

    const storedRevision = pendingRevisions.get(approved.confirmationId);
    pendingRevisions.delete(approved.confirmationId);

    if (opts.revision) {
      const currentRevision = await opts.revision.read();
      const expected = storedRevision && storedRevision.capability === opts.capability ? storedRevision.expected : undefined;
      const conflict =
        expected === undefined ||
        (opts.revision.isConflict ? opts.revision.isConflict(expected, currentRevision) : expected !== currentRevision);
      if (conflict) {
        return opts.revision.onConflict(opts.capability, currentRevision, expected);
      }
    }

    const approvedRevision = storedRevision?.expected;
    const meta = storedRevision?.meta as TMeta | undefined;

    try {
      const result = await opts.run({ approved, approvedRevision, meta });
      if (opts.formatSuccess) {
        return opts.formatSuccess(result, { capability: opts.capability, approvedRevision, meta });
      }
      return { status: "executed", capability: opts.capability, result };
    } catch (error) {
      if (opts.rethrowErrors) throw error;
      if (opts.formatError) return opts.formatError(error, opts.capability);
      return {
        status: "failed",
        capability: opts.capability,
        error: normalizeMutationError(error),
      };
    }
  }

  return {
    executeGuarded,
    get pendingRevisionCount() {
      pruneRevisions();
      return pendingRevisions.size;
    },
  };
}

export type McpMutationGuard = ReturnType<typeof createMcpMutationGuard>;
