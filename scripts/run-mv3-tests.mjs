import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const tsxCliPath = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");

export const TEST_FILES = [
  "tests/mv3/search-queue-reset.ts",
  "tests/mv3/run.ts",
  "tests/mv3/collection.ts",
  "tests/mv3/collection-state.ts",
  "tests/mv3/ptd-integration.ts",
  "tests/mv3/site-definition-sync.ts",
  "tests/mv3/ptpp-backup.ts",
  "tests/mv3/durable-tasks.ts",
  "tests/mv3/backup-policy.ts",
  "tests/mv3/backup-retention.ts",
  "tests/mv3/backup-restore.ts",
  "tests/mv3/download-policy.ts",
  "tests/mv3/download-error.ts",
  "tests/mv3/clear-all.ts",
  "tests/mv3/search-run.ts",
  "tests/mv3/search-runtime-session.ts",
  "tests/mv3/search-layout.ts",
  "tests/mv3/responsive-table.ts",
  "tests/mv3/settings-navigation.ts",
  "tests/mv3/movie-suggestions.ts",
  "tests/mv3/movie-entity.ts",
  "tests/mv3/movie-info-card.ts",
  "tests/mv3/search-privacy.ts",
  "tests/mv3/ai-session.ts",
  "tests/mv3/ai-assistant.ts",
  "tests/mv3/options-page-navigation.ts",
  "tests/mv3/mcp-search.ts",
  "tests/mv3/mcp-download-actions.ts",
  "tests/mv3/mcp-actions.ts",
  "tests/mv3/mcp-read.ts",
  "tests/mv3/mcp-backups.ts",
  "tests/mv3/mcp-writes.ts",
  "tests/mv3/clipboard.ts",
  "tests/mv3/mcp-backup-capabilities.ts",
  "tests/mv3/mcp-backup-failure.ts",
  "tests/mv3/mcp-local-references.ts",
  "tests/mv3/content-bridge.ts",
  "tests/mv3/content-toolbar-menu.ts",
  "tests/mv3/mcp-downloader-config.ts",
  "tests/mv3/mcp-site-capabilities.ts",
  "tests/mv3/mcp-signin.ts",
  "tests/mv3/mcp-search-solutions.ts",
  "tests/mv3/mcp-operation-service.ts",
  "tests/mv3/mcp-operation-export.ts",
  "tests/mv3/mcp-operation-presentation.ts",
  "tests/mv3/mcp-confirmation.ts",
  "tests/mv3/mcp-ui.ts",
  "tests/mv3/mcp-ui-capabilities.ts",
  "tests/mv3/mcp-user-data.ts",
  "tests/mv3/mcp-user-history.ts",
  "tests/mv3/mcp-user-refresh.ts",
  "tests/mv3/mcp-page-context.ts",
  "tests/mv3/mcp-page-state.ts",
  "tests/mv3/mcp-charts.ts",
  "tests/mv3/markdown.ts",
  "tests/mv3/site-signin.ts",
  "tests/mv3/site-actions.ts",
  "tests/mv3/client-dashboard.ts",
  "tests/mv3/toolbar-position.ts",
  "tests/mv3/mcp-settings.ts",
  "tests/mv3/mcp-session.ts",
  "tests/mv3/runtime-browser.ts",
  "tests/mv3/runtime-update.ts",
  "tests/mv3/pinia-persistence.ts",
  "tests/mv3/pinia-persistence-plugin.ts",
  "tests/mv3/phase2-assets.ts",
  "tests/mv3/phase3-arch.ts",
  "tests/mv3/rpc-integrity.ts",
  "tests/mv3/site-rate-limiter.ts",
  "tests/mv3/phase4a-mcp-lazy.ts",
  "tests/mv3/phase4b-mcp-governance.ts",
  "tests/mv3/storage-queue.ts",
  "tests/mv3/phase4c-arch-cleanup.ts",
];

function parseArgs(argv) {
  let filter = "";
  let concurrency = Math.min(8, Math.max(2, os.availableParallelism()));
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--sequential") {
      concurrency = 1;
    } else if (arg === "--filter" && argv[i + 1]) {
      filter = argv[++i].toLocaleLowerCase();
    } else if (arg.startsWith("--filter=")) {
      filter = arg.slice("--filter=".length).toLocaleLowerCase();
    } else if (arg === "--concurrency" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 32) concurrency = parsed;
    } else if (arg.startsWith("--concurrency=")) {
      const parsed = Number.parseInt(arg.slice("--concurrency=".length), 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 32) concurrency = parsed;
    }
  }
  return { filter, concurrency };
}

function assertAllDiskTestsRegistered() {
  const registered = new Set(TEST_FILES);
  const diskFiles = fs
    .readdirSync(path.join(repoRoot, "tests", "mv3"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `tests/mv3/${name}`);
  const missing = diskFiles.filter((file) => !registered.has(file));
  if (missing.length) {
    throw new Error(`Unregistered MV3 test file(s) not listed in scripts/run-mv3-tests.mjs: ${missing.join(", ")}`);
  }
}

function runTestFile(testFile) {
  const startedAt = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsxCliPath, testFile], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("close", (code, signal) => {
      const durationMs = performance.now() - startedAt;
      resolve({
        testFile,
        code: code ?? (signal ? 1 : 0),
        signal,
        durationMs,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

async function main() {
  assertAllDiskTestsRegistered();
  if (!fs.existsSync(tsxCliPath)) {
    throw new Error(`tsx CLI not found at ${tsxCliPath}`);
  }

  const { filter, concurrency } = parseArgs(process.argv.slice(2));
  const selected = filter
    ? TEST_FILES.filter((file) => file.toLocaleLowerCase().includes(filter))
    : [...TEST_FILES];
  if (!selected.length) {
    throw new Error(`No MV3 tests matched filter "${filter}"`);
  }

  const suiteStarted = performance.now();
  const results = new Array(selected.length);
  let cursor = 0;

  const workers = Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= selected.length) return;
      results[idx] = await runTestFile(selected[idx]);
    }
  });

  await Promise.all(workers);
  const totalSeconds = (performance.now() - suiteStarted) / 1_000;
  const failures = results.filter((item) => item.code !== 0);

  for (const failure of failures) {
    console.error(`\n[FAIL] ${failure.testFile} (exit ${failure.code}, ${(failure.durationMs / 1_000).toFixed(2)}s)`);
    if (failure.stdout.trim()) console.error(failure.stdout.trimEnd());
    if (failure.stderr.trim()) console.error(failure.stderr.trimEnd());
  }

  const slowest = [...results]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 5)
    .map((item) => `${path.basename(item.testFile)}=${(item.durationMs / 1_000).toFixed(2)}s`)
    .join(", ");

  if (failures.length) {
    console.error(
      `\n${selected.length - failures.length}/${selected.length} MV3 tests passed (${failures.length} failed) in ${totalSeconds.toFixed(2)}s [concurrency=${concurrency}; slowest: ${slowest}]`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `${selected.length}/${selected.length} MV3 tests passed in ${totalSeconds.toFixed(2)}s [concurrency=${concurrency}; slowest: ${slowest}]`,
  );
}

await main();
