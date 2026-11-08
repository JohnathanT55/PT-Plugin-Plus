import assert from "node:assert/strict";
import { copyTextToClipboard } from "../../app/src/entries/offscreen/utils/clipboardText.ts";

const originalDocument = globalThis.document;
let execResult = true;
let copiedText = "";
let removed = false;
const textarea = {
  value: "",
  style: {} as Record<string, string>,
  setAttribute() {},
  focus() {},
  select() {},
  setSelectionRange() {},
  remove() { removed = true; },
};
globalThis.document = {
  body: { appendChild(element: typeof textarea) { copiedText = element.value; } },
  createElement() { return textarea; },
  execCommand(command: string) { assert.equal(command, "copy"); return execResult; },
} as unknown as Document;

assert.equal(copyTextToClipboard("private-link-1\nprivate-link-2"), true);
assert.equal(copiedText, "private-link-1\nprivate-link-2");
assert.equal(removed, true, "temporary textarea is removed after copy attempt");
execResult = false;
removed = false;
assert.equal(copyTextToClipboard("private-link"), false, "clipboard command failure is not reported as success");
assert.equal(removed, true);
assert.equal(copyTextToClipboard(""), false, "empty payload is not reported as copied");
globalThis.document = originalDocument;

console.log("Clipboard utility tests passed: copies only when execCommand confirms success and always cleans up.");
