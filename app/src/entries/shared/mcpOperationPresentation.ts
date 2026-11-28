export type TMcpOperationOutcomeKey = "success" | "failed" | "partial" | "cancelled" | "expired" | "rejected" | "running" | "unknown" | "pending" | "queued";

const successStatuses = new Set(["applied", "executed", "success", "completed", "updated", "created", "deleted", "cleared", "queued", "no_change"]);
const failedStatuses = new Set(["failed", "error", "conflict", "invalid", "not_found", "partial_failure", "cancelled", "canceled", "expired", "rejected"]);

export function mcpOperationOutcomeKey(item: {
  status?: string;
  error?: { code?: string };
  result?: Record<string, unknown>;
}): TMcpOperationOutcomeKey {
  const code = item.error?.code;
  const resultStatus = typeof item.result?.status === "string" ? item.result.status : undefined;
  if (code === "cancelled" || code === "canceled" || resultStatus === "cancelled" || resultStatus === "canceled") return "cancelled";
  if (code === "expired" || resultStatus === "expired") return "expired";
  if (code === "rejected" || resultStatus === "rejected") return "rejected";
  if (code === "partial_failure" || resultStatus === "partial_failure") return "partial";
  if (resultStatus && failedStatuses.has(resultStatus)) return "failed";
  if (resultStatus === "unknown") return "unknown";
  // A terminal journal status is authoritative over a success-looking nested
  // transport envelope (for example failed -> executed).
  if (item.status === "failed") return "failed";
  if (item.status === "unknown") return "unknown";
  if (item.status === "pending") return "pending";
  if (item.status === "running") return "running";
  if (resultStatus === "queued") return "queued";
  if (resultStatus && successStatuses.has(resultStatus)) return "success";
  if (resultStatus === "pending" || resultStatus === "confirmation_required" || resultStatus === "proposal") return "pending";
  if (resultStatus === "running") return "running";
  return item.status === "done" ? "success" : "unknown";
}

export interface IMcpConfirmationOutcome {
  succeeded: boolean;
  terminal: boolean;
  expired: boolean;
  status?: string;
  error?: string;
}

function collectStatuses(value: unknown, statuses: string[] = [], depth = 0): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 8) return statuses;
  const record = value as Record<string, unknown>;
  if (record.success === false || (typeof record.failedCount === "number" && record.failedCount > 0)) statuses.push("partial_failure");
  if (record.success === true) statuses.push("success");
  if (record.error && typeof record.error === "object" && !Array.isArray(record.error)) {
    const code = (record.error as Record<string, unknown>).code;
    if (typeof code === "string") statuses.push(code);
  }
  if (typeof record.status === "string") statuses.push(record.status);
  if (typeof record.result === "object") collectStatuses(record.result, statuses, depth + 1);
  if (typeof record.operation === "object") collectStatuses(record.operation, statuses, depth + 1);
  return statuses;
}

/** A transport-level ok is not proof that the requested business operation succeeded. */
export function inspectMcpConfirmationOutcome(response: {
  ok: boolean;
  result?: unknown;
  error?: string;
}): IMcpConfirmationOutcome {
  const statuses = response.result === true ? ["success"] : collectStatuses(response.result);
  const root = response.result && typeof response.result === "object" && !Array.isArray(response.result)
    ? response.result as Record<string, unknown>
    : undefined;
  if (root?.status === "failed" || root?.status === "unknown") statuses.unshift(root.status);
  const status = statuses.find((item) => failedStatuses.has(item)) ?? [...statuses].reverse().find((item) => item !== "executed");
  const failed = statuses.find((item) => failedStatuses.has(item));
  const uncertain = statuses.some((item) => item === "unknown" || item === "pending" || item === "running" || item === "confirmation_required" || item === "proposal");
  const succeeded = response.ok && !failed && !uncertain && statuses.some((item) => successStatuses.has(item));
  const findNestedError = (value: unknown, depth = 0): unknown => {
    if (!value || typeof value !== "object" || Array.isArray(value) || depth > 8) return undefined;
    const record = value as Record<string, unknown>;
    const error = record.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>).message
      : undefined;
    return typeof error === "string" ? error : findNestedError(record.result, depth + 1) ?? findNestedError(record.operation, depth + 1);
  };
  const nestedError = findNestedError(response.result);
  const expired = statuses.some((item) => ["expired", "not_found", "cancelled", "canceled"].includes(item))
    || /expired|过期|已取消/i.test((typeof nestedError === "string" ? nestedError : "") + " " + (response.error ?? ""));
  const terminal = !statuses.some((item) => ["pending", "running", "confirmation_required", "proposal"].includes(item));
  return {
    succeeded,
    terminal,
    expired,
    ...(status ? { status } : {}),
    ...(typeof nestedError === "string" ? { error: nestedError } : response.error ? { error: response.error } : {}),
  };
}
