import assert from "node:assert/strict";
import { projectBackupFile, projectBackupPreview } from "../../app/src/entries/offscreen/utils/mcpBackupProjection.ts";

const backupFiles = [
  {
    filename: "PTPP_backup_private_1.zip",
    path: "/private/backups/PTPP_backup_private_1.zip",
    time: 100,
    size: 2048,
    classification: "automatic",
    disposition: "candidate",
    reason: "age",
    identity: { createdAt: 100, trigger: "interval", scopeKind: "full", scopeFingerprint: "scope-hash", encryption: "encrypted" },
  },
  {
    filename: "manual-private.zip",
    path: "/private/backups/manual-private.zip",
    time: 200,
    size: "N/A",
    classification: "manual",
    disposition: "protected",
    reason: "manual",
  },
];

const file = projectBackupFile(backupFiles[0], 0);
assert.equal(file.disposition, "candidate");
assert.equal(file.createdAt, 100);
assert.equal(file.size, 2048);
assert.match(String(file.fileKey), /^backup-[0-9a-f]+$/);
assert.equal("path" in file, false);
assert.equal("filename" in file, false);
assert.equal(file.scopeFingerprint, "scope-hash");

const preview = projectBackupPreview({
  token: "preview-token-private",
  generatedAt: 300,
  includeLegacyOnce: true,
  files: backupFiles,
  candidatePaths: [backupFiles[0].path],
  namespaceId: "namespace-private",
  keepCount: 1,
  protectedCount: 1,
  candidateCount: 1,
  candidateBytes: 2048,
  unknownCandidateSizeCount: 0,
});
assert.equal(preview.candidateCount, 1);
assert.equal(preview.candidateFileKeys.length, 1);
assert.equal(preview.previewToken, "preview-token-private");
assert.equal("candidatePaths" in preview, false);
assert.equal("namespaceId" in preview, false);
assert.equal("path" in preview.files[0], false);
assert.equal("filename" in preview.files[0], false);

console.log("MCP backup projection tests passed: inventory and cleanup previews omit paths, filenames and namespace data.");
