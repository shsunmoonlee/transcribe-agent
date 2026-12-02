#!/usr/bin/env node
// Refreshes src/mcp-tools.json, the tool list `transcribe-so mcp` serves when TRANSCRIBE_API_KEY is
// not set (so a client or a registry can list the tools before the user adds a key).
//
//   TRANSCRIBE_API_KEY=tsk_live_... node scripts/snapshot-mcp-tools.mjs   rewrite the snapshot
//   node scripts/snapshot-mcp-tools.mjs --check                           compare it with the public
//                                                                         server card (no key needed)
//
// Run it before every CLI release. The key must have write scope: a read-only key gets a smaller
// tool list and other instructions, so a result without `transcribe` is refused.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "src", "mcp-tools.json");
const BASE = "https://transcribe.so";
const PROTOCOL = "2025-11-25";

function fail(message) {
  console.error(`snapshot-mcp-tools: ${message}`);
  process.exit(1);
}

async function check() {
  const snap = JSON.parse(readFileSync(OUT, "utf8"));
  const res = await fetch(`${BASE}/.well-known/mcp/server-card.json`);
  if (!res.ok) fail(`server card answered HTTP ${res.status}`);
  const card = await res.json();
  const live = new Set((card.tools || []).map((t) => (typeof t === "string" ? t : t.name)));
  const ours = new Set(snap.tools.map((t) => t.name));
  const missing = [...live].filter((n) => !ours.has(n));
  const extra = [...ours].filter((n) => !live.has(n));
  const problems = [];
  if (missing.length) problems.push(`tools on the server but not in the snapshot: ${missing.join(", ")}`);
  if (extra.length) problems.push(`tools in the snapshot but not on the server: ${extra.join(", ")}`);
  const liveVersion = card.serverInfo && card.serverInfo.version;
  if (liveVersion && liveVersion !== snap.serverInfo.version) {
    problems.push(`server version ${liveVersion}, snapshot ${snap.serverInfo.version}`);
  }
  if (problems.length) fail(`${problems.join("; ")}. Refresh it with a write-scope key.`);
  console.log(`snapshot matches the server card (${ours.size} tools, server ${snap.serverInfo.version})`);
}

async function refresh() {
  const key = (process.env.TRANSCRIBE_API_KEY || "").trim();
  if (!key) fail("TRANSCRIBE_API_KEY is not set");
  if (!/^[\x21-\x7e]+$/.test(key)) fail("TRANSCRIBE_API_KEY contains spaces or control characters");
  const post = async (body) => {
    let res;
    try {
      res = await fetch(`${BASE}/mcp`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${key}`,
          "mcp-protocol-version": PROTOCOL,
          "user-agent": "transcribe-so-cli snapshot-mcp-tools",
        },
        body: JSON.stringify(body),
      });
    } catch {
      fail(`could not reach ${BASE}/mcp`);
    }
    if (!res.ok) fail(`${body.method} answered HTTP ${res.status}`);
    const text = await res.text();
    const json = (res.headers.get("content-type") || "").includes("text/event-stream")
      ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).pop().slice(5))
      : JSON.parse(text);
    if (json.error) fail(`${body.method} returned an error: ${json.error.message}`);
    return json.result;
  };
  const init = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "transcribe-so-snapshot", version: "1" } },
  });
  const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const tools = list.tools || [];
  if (!tools.some((t) => t.name === "transcribe")) fail("the tool list has no `transcribe`: use a key with write scope");
  const snap = {
    serverInfo: init.serverInfo,
    capabilities: init.capabilities,
    instructions: init.instructions ?? null,
    tools,
  };
  writeFileSync(OUT, JSON.stringify(snap, null, 2) + "\n");
  console.log(`wrote ${tools.length} tools (server ${init.serverInfo.version}) to src/mcp-tools.json`);
}

if (process.argv.includes("--check")) await check();
else await refresh();
