import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const messagesPath = path.join(repoRoot, "app/src/entries/messages.ts");
const messagesSource = fs.readFileSync(messagesPath, "utf8");

// 1. Parse all RPC names declared on ProtocolMap in app/src/entries/messages.ts
const protocolMatch = messagesSource.match(/interface\s+ProtocolMap\s+extends\s+TMessageMap\s*\{([\s\S]*?)^\}/m);
assert(protocolMatch, "Could not locate ProtocolMap interface in messages.ts");

const declaredRpcs = new Set<string>();
for (const line of protocolMatch[1].split(/\r?\n/)) {
  const member = line.match(/^\s{2}([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:<|\()/);
  if (member) {
    declaredRpcs.add(member[1]);
  }
}
assert(declaredRpcs.size >= 40, `Expected >= 40 ProtocolMap declarations, found ${declaredRpcs.size}`);

// 2. Collect all onMessage(...) registrations and sendMessage(...) call sites across app/src/
function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(abs));
    } else if (/\.(ts|tsx|vue)$/.test(entry.name)) {
      results.push(abs);
    }
  }
  return results;
}

const sourceFiles = walkSourceFiles(path.join(repoRoot, "app/src"));
const activeHandlers = new Map<string, string[]>();
const deferredNativeHandlers = new Set<string>();
const sendCalls = new Map<string, string[]>();

for (const absPath of sourceFiles) {
  const rel = path.relative(repoRoot, absPath).replaceAll("\\", "/");
  if (rel === "app/src/entries/messages.ts") continue;

  const content = fs.readFileSync(absPath, "utf8");
  const isDeferredNative = rel === "app/src/entries/background/utils/nativeMessaging.ts";

  for (const match of content.matchAll(/\bonMessage\(\s*["']([^"']+)["']/g)) {
    const rpcName = match[1];
    assert(declaredRpcs.has(rpcName), `onMessage("${rpcName}") in ${rel} is not declared on ProtocolMap`);
    if (isDeferredNative) {
      deferredNativeHandlers.add(rpcName);
    } else {
      const list = activeHandlers.get(rpcName) ?? [];
      list.push(rel);
      activeHandlers.set(rpcName, list);
    }
  }

  for (const match of content.matchAll(/\bsendMessage\(\s*["']([^"']+)["']/g)) {
    const rpcName = match[1];
    assert(declaredRpcs.has(rpcName), `sendMessage("${rpcName}") in ${rel} is not declared on ProtocolMap`);
    const list = sendCalls.get(rpcName) ?? [];
    list.push(rel);
    sendCalls.set(rpcName, list);
  }
}

// 3. Every sendMessage(...) target in active code must have an active onMessage(...) handler,
//    except the explicitly deferred nativeMessaging bridge RPCs.
const allowedDeferredSendTargets = new Set([
  "nativeBridgeGetStatus",
  "nativeBridgeSetEnabled",
  "nativeBridgeReconnect",
]);

// Temporary allowance until Step 4 removes MediaServerEntity.
const legacyUnwiredRpcs = new Set(["getMediaServerSearchResult"]);

for (const [rpcName, callers] of sendCalls.entries()) {
  if (legacyUnwiredRpcs.has(rpcName)) continue;
  if (allowedDeferredSendTargets.has(rpcName)) {
    assert(
      deferredNativeHandlers.has(rpcName),
      `Deferred RPC "${rpcName}" should remain handled in nativeMessaging.ts`,
    );
    continue;
  }
  assert(
    activeHandlers.has(rpcName),
    `Dangling RPC call sendMessage("${rpcName}") in [${callers.join(", ")}] has no active onMessage handler`,
  );
}

console.log(
  `RPC bi-directional integrity passed (${declaredRpcs.size} declared, ${activeHandlers.size} active handlers, ${sendCalls.size} unique send targets).`,
);
