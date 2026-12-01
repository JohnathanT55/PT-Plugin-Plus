import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync("app/src/entries/options/views/Overview/SearchEntity/utils/search.ts", "utf8");
const beginRun = source.match(/export function beginSearchRun\(\): number \{([\s\S]*?)\n\}/)?.[1] ?? "";
assert.match(beginRun, /searchQueue\.start\(\)/, "a new search run resumes a queue paused by a previous page instance");
assert.match(beginRun, /searchQueue\.clear\(\)/, "a new search run clears stale queued work");
assert.match(beginRun, /searchRunGuard\.begin\(\)/, "a new search run invalidates late results");

console.log("Search queue reset contract passed: new runs resume, clear stale work, and invalidate late results.");
