import assert from "node:assert/strict";
import fs from "node:fs";
import { formatMcpDiffValue, inspectMcpConfirmationOutcome, mcpDiffPathLabel, mcpOperationLabel, mcpOperationOutcomeKey, mcpOperationSourceLabel, visibleMcpConfirmationDiff } from "../../app/src/entries/shared/mcpOperationPresentation.ts";
import { SETTINGS_FIELD_LABELS, SETTINGS_SECTION_LABELS, settingsFieldLabel, settingsFieldSection } from "../../app/src/entries/shared/settingsFieldLabels.ts";
import { MCP_SETTINGS_PATHS } from "../../app/src/entries/offscreen/utils/mcpSettingsCapabilities.ts";

assert.equal(mcpOperationOutcomeKey({ status: "done" }), "success");
assert.equal(mcpOperationOutcomeKey({ status: "done", result: { status: "queued" } }), "queued", "acceptance is not final download success");
assert.equal(mcpOperationOutcomeKey({ status: "failed", error: { code: "cancelled" } }), "cancelled");
assert.equal(mcpOperationOutcomeKey({ status: "failed", error: { code: "expired" } }), "expired");
assert.equal(mcpOperationOutcomeKey({ status: "failed", error: { code: "partial_failure" } }), "partial");
assert.equal(mcpOperationOutcomeKey({ status: "unknown" }), "unknown");
assert.equal(mcpOperationOutcomeKey({ status: "failed", result: { status: "executed" }, error: { code: "action_failed" } }), "failed", "journal failure takes precedence over success-looking nested transport state");
assert.equal(mcpOperationOutcomeKey({ status: "unknown", result: { status: "executed" } }), "unknown", "journal uncertainty takes precedence over nested execution acknowledgement");

assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { status: "completed", success: true } } }).succeeded, true);
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { status: "partial_failure", failedCount: 1 } } }).succeeded, false, "partial failures must not be treated as success");
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { status: "conflict" } } }).succeeded, false, "business conflicts must not be treated as success");
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { status: "failed" } } }).succeeded, false);
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "unknown", result: { status: "executed" } } }).succeeded, false, "unknown outer operation must not be promoted by nested executed status");
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "failed", result: { status: "executed" }, error: { code: "action_failed" } } }).succeeded, false);
assert.equal(inspectMcpConfirmationOutcome({ ok: true, result: { status: "executed", result: { success: false } } }).succeeded, false);
assert.equal(inspectMcpConfirmationOutcome({ ok: false, error: "bridge unavailable" }).succeeded, false);

assert.equal(
  mcpOperationLabel("ptpp.settings.apply_patch", "在用户明确确认后应用已校验的设置修改。用 changes 数组（每项含 path 和 value）或 patch 映射；必须先取得用户确认令牌。"),
  "应用设置修改",
  "stored model-facing capability descriptions are replaced by user-facing labels",
);
assert.equal(mcpOperationLabel("ptpp.backups.delete", "删除一个或多个已列出的远程备份文件；必须明确确认。"), "删除远程备份文件");
assert.equal(mcpOperationLabel("ptpp.command.backups.restore", "恢复备份数据"), "恢复备份数据", "local command summaries are already user-facing and kept");
assert.equal(mcpOperationLabel("ptpp.future.action", "未来操作"), "未来操作", "unknown capabilities fall back to the stored summary");
assert.equal(mcpOperationSourceLabel("ui"), "页面操作");
assert.equal(mcpOperationSourceLabel("ai"), "AI 助手");
assert.deepEqual(
  visibleMcpConfirmationDiff([{ path: "fields", after: ["config"] }, { path: "revision", before: "abc", after: "执行前不得变化" }, { path: "searchEntity.queueConcurrency", before: 8, after: 2 }, null]),
  [
    { path: "fields", label: "数据范围", before: "未设置", after: "config" },
    { path: "searchEntity.queueConcurrency", label: "搜索 · 请求队列长度", before: "8", after: "2" },
  ],
  "confirmation cards hide internal revision guards and show readable field names",
);

// Every writable settings path has a readable label that matches the settings page.
const zhLocale = JSON.parse(fs.readFileSync("app/src/locales/zh_CN.json", "utf8"));
const enLocale = JSON.parse(fs.readFileSync("app/src/locales/en.json", "utf8"));
const lookup = (locale: unknown, key: string): unknown => {
  let value = key.split(".").reduce<unknown>((node, part) => (node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined), locale);
  for (let depth = 0; typeof value === "string" && value.startsWith("@:") && depth < 4; depth += 1) value = lookup(locale, value.slice(2));
  return value;
};
for (const path of MCP_SETTINGS_PATHS) {
  const label = SETTINGS_FIELD_LABELS[path];
  assert(label, `settings path ${path} has a display label`);
  assert.equal(lookup(zhLocale, label[0]), label[1], `${path} Chinese label matches the locale`);
  assert.equal(typeof lookup(enLocale, label[0]), "string", `${path} label key exists in the English locale`);
  assert(settingsFieldSection(path), `${path} belongs to a settings section`);
}
for (const [key, zh] of Object.values(SETTINGS_SECTION_LABELS)) assert.equal(lookup(zhLocale, key), zh);
assert.equal(settingsFieldLabel("searchEntity.queueConcurrency"), "搜索 · 请求队列长度");
assert.equal(settingsFieldLabel("userInfo.queueConcurrency"), "用户数据 · 请求队列长度", "identical field names stay distinguishable by section");
assert.equal(settingsFieldLabel("searchEntity.queueConcurrency", (key) => (key.endsWith("search") ? "Search" : "")), "Search · 请求队列长度", "an empty translation falls back to the Chinese label");
assert.equal(settingsFieldLabel("unknown.path"), undefined);

// Values and dynamic paths are readable.
assert.equal(formatMcpDiffValue(true), "开启");
assert.equal(formatMcpDiffValue(false), "关闭");
assert.equal(formatMcpDiffValue([]), "无");
assert.equal(formatMcpDiffValue(["a", "b"]), "a、b");
assert.equal(formatMcpDiffValue(3 * 1024 ** 3, "totalBytes"), "3.00 GiB");
assert.equal(formatMcpDiffValue({ name: "qb", type: "qBittorrent", fields: ["timeout"], privateDraft: false }), "名称：qb，类型：qBittorrent，数据范围：timeout，包含页面草稿：关闭", "objects never render as [object Object]");
assert.equal(mcpDiffPathLabel("solutions.abc123"), "搜索方案 · abc123");
assert.equal(mcpDiffPathLabel("advanceAddTorrentOptions.paused"), "高级添加选项 · paused");
assert.equal(mcpDiffPathLabel("2026-12-01"), "2026-12-01", "unknown paths such as history dates are shown as-is");
console.log("MCP operation presentation tests passed: shared status mapping and nested business outcome classification, user-facing labels.");
