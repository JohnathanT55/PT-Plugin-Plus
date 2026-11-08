import { redactMcpText } from "@/shared/mcpRedaction.ts";

type JsonObject = Record<string, unknown>;

function text(value: unknown, max = 240): string | undefined {
  return typeof value === "string" && value.trim() ? redactMcpText(value.trim(), max) : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function opaqueBackupFileKey(file: JsonObject, index: number): string {
  const source = [file.path, file.filename, file.time, file.size, index].map((value) => String(value ?? "")).join("\u001f");
  let hash = 2166136261;
  for (let i = 0; i < source.length; i += 1) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return `backup-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/** Project remote inventory without exposing path, filename or namespace data. */
export function projectBackupFile(raw: unknown, index: number): Record<string, unknown> {
  const file = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as JsonObject : {};
  const identity = file.identity && typeof file.identity === "object" && !Array.isArray(file.identity)
    ? file.identity as JsonObject
    : undefined;
  return {
    fileKey: opaqueBackupFileKey(file, index),
    createdAt: number(file.time) ?? number(identity?.createdAt),
    size: typeof file.size === "number" && Number.isFinite(file.size) ? file.size : "unknown",
    classification: text(file.classification, 32),
    disposition: text(file.disposition, 32),
    reason: text(file.reason, 64),
    ...(identity ? {
      trigger: text(identity.trigger, 32),
      scopeKind: text(identity.scopeKind, 32),
      scopeFingerprint: text(identity.scopeFingerprint, 128),
      encryption: text(identity.encryption, 32),
    } : {}),
  };
}

export function projectBackupPreview(raw: unknown) {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as JsonObject : {};
  const files = Array.isArray(value.files) ? value.files.map(projectBackupFile) : [];
  return {
    previewToken: text(value.token, 240),
    generatedAt: number(value.generatedAt),
    includeLegacyOnce: value.includeLegacyOnce === true,
    files,
    candidateFileKeys: files.filter((file) => file.disposition === "candidate").map((file) => file.fileKey),
    keepCount: number(value.keepCount) ?? 0,
    protectedCount: number(value.protectedCount) ?? 0,
    candidateCount: number(value.candidateCount) ?? 0,
    candidateBytes: number(value.candidateBytes) ?? 0,
    unknownCandidateSizeCount: number(value.unknownCandidateSizeCount) ?? 0,
    oldestCandidateAt: number(value.oldestCandidateAt),
    newestCandidateAt: number(value.newestCandidateAt),
  };
}
