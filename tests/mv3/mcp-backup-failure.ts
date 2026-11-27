import assert from "node:assert/strict";

import { createMcpBackupCapabilities } from "../../app/src/entries/offscreen/utils/mcpBackupCapabilities.ts";
import { McpConfirmationStore } from "../../app/src/entries/offscreen/utils/mcpConfirmation.ts";
import { McpLocalReferenceStore } from "../../app/src/entries/offscreen/utils/mcpLocalReferences.ts";

const restoreData: any = {
  manifest: {
    version: "2.1.0",
    encryption: false,
    files: {
      config: { hash: "config", name: "config" },
      metadata: { hash: "metadata", name: "metadata" },
      userInfo: { hash: "userInfo", name: "userInfo" },
      cookies: { hash: "cookies", name: "cookies" },
    },
  },
  config: { theme: "dark" },
  metadata: { snapshots: {} },
  userInfo: { siteA: { level: "User" } },
  cookies: { "site.invalid": [] },
};

const references = new McpLocalReferenceStore(() => Date.now(), 8 * 1024 * 1024, 32);
const confirmations = new McpConfirmationStore({
  createToken: (() => {
    let n = 0;
    return () => `backup-test-token-${++n}`;
  })(),
});
const requests: string[] = [];
let restoreMode: "partial" | "blocked" = "partial";
let enteredBlockedRestore: (() => void) | undefined;
let releaseBlockedRestore: (() => void) | undefined;
const blockedEntered = new Promise<void>((resolve) => {
  enteredBlockedRestore = resolve;
});

const sendMessage = async (type: string): Promise<unknown> => {
  requests.push(type);
  if (type === "getExtStorage") return { backupServers: {} };
  throw new Error(`unexpected message: ${type}`);
};

const registry = createMcpBackupCapabilities(sendMessage, {
  confirmationStore: confirmations,
  references,
  restoreBackup: async (_data, _options, progress) => {
    if (restoreMode === "blocked") {
      enteredBlockedRestore?.();
      await new Promise<void>((resolve) => {
        releaseBlockedRestore = resolve;
      });
      return true;
    }
    progress({ phase: "config", field: "config", completedFields: ["config"] } as any);
    throw new Error("fixture restore failed after config");
  },
});
const handler = (id: string) => registry.handlers.get(id as any)!;
const request = (capability: string, input: unknown, token?: string) =>
  ({
    requestId: crypto.randomUUID(),
    capability,
    input,
    ...(token ? { confirmationToken: token } : {}),
  }) as any;

async function prepare() {
  const ref = references.put("backup", restoreData).ref;
  const prepared: any = await handler("ptpp.backups.restore_prepare")({ fileRef: ref });
  assert.equal(prepared.status, "ready");
  return prepared.restoreToken as string;
}

async function waitForStatus(jobId: string, expected: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status: any = await handler("ptpp.backups.restore_status")({ restoreJobId: jobId });
    if (status.status === expected) return status;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(`restore job did not reach ${expected}`);
}

// A restore that reports progress and then fails must retain completed fields
// and expose partial_failure, never claiming an atomic rollback.
const partialToken = await prepare();
const partialInput = { restoreToken: partialToken, fields: ["config", "userInfo"] };
const partialProposal: any = await handler("ptpp.backups.restore")(
  partialInput,
  request("ptpp.backups.restore", partialInput),
);
const partialResult: any = await handler("ptpp.backups.restore")(
  partialInput,
  request("ptpp.backups.restore", partialInput, confirmations.approve(partialProposal.confirmationId)),
);
assert.equal(partialResult.status, "queued");
const partialStatus: any = await waitForStatus(partialResult.result.restoreJobId, "partial_failure");
assert.deepEqual(partialStatus.completedFields, ["config"]);
assert.equal(partialStatus.completedCount, 1);
assert.match(partialStatus.error, /fixture restore failed/);

// A second restore is rejected while the first is still running. It must not
// consume the prepared preview or execute a second restore.
restoreMode = "blocked";
const firstBlockedToken = await prepare();
const secondBlockedToken = await prepare();
const firstInput = { restoreToken: firstBlockedToken, fields: ["config"] };
const secondInput = { restoreToken: secondBlockedToken, fields: ["userInfo"] };
const firstProposal: any = await handler("ptpp.backups.restore")(
  firstInput,
  request("ptpp.backups.restore", firstInput),
);
const firstQueued: any = await handler("ptpp.backups.restore")(
  firstInput,
  request("ptpp.backups.restore", firstInput, confirmations.approve(firstProposal.confirmationId)),
);
await blockedEntered;
const secondProposal: any = await handler("ptpp.backups.restore")(
  secondInput,
  request("ptpp.backups.restore", secondInput),
);
const secondConflict: any = await handler("ptpp.backups.restore")(
  secondInput,
  request("ptpp.backups.restore", secondInput, confirmations.approve(secondProposal.confirmationId)),
);
assert.equal(secondConflict.status, "conflict");
assert.equal(secondConflict.result.status, "conflict");
releaseBlockedRestore?.();
await waitForStatus(firstQueued.result.restoreJobId, "completed");
assert.equal(requests.filter((item) => item === "executePtpCommand").length, 0);

console.log(
  "MCP backup failure/conflict tests passed: partial progress is preserved and concurrent restores are rejected.",
);
