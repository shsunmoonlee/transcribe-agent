// `transcribe-so mcp`: the transcribe.so MCP server over stdio, for clients that start a local
// process (Claude Desktop, Cursor, Windsurf, Zed, registries that introspect a Docker image).
//
// With TRANSCRIBE_API_KEY set, every request is forwarded to https://transcribe.so/mcp, so the
// tools, results and instructions are the hosted server's own. Without a key, the process still
// starts: initialize and tools/list answer from src/mcp-tools.json (refreshed by
// scripts/snapshot-mcp-tools.mjs) and tools/call returns a setup message, with no network call.
//
// Rules this file keeps:
//   - stdout carries only newline-delimited JSON-RPC, one message per write; logs go to stderr.
//   - Every client request with an id gets exactly one response with that id, whatever HTTP did.
//   - No request is ever retried (transcribe, renderClip and retryTranscription can cost money).
//   - The key is never logged or echoed, goes only to https://transcribe.so unless
//     --allow-custom-host, and never follows a redirect.
//   - The hosted server is stateless and answers JSON, so there is no GET stream or DELETE;
//     notifications are not forwarded and ping is answered here.
import snapshot from '../mcp-tools.json';
import { DEFAULT_API_URL } from '../config';
import { CLI_VERSION } from '../version';

export type JsonRpcId = string | number | null;

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

export interface ProxyConfig {
  apiKey: string | null;
  endpoint: string;
}

export interface ProxyState {
  protocolVersion: string | null;
  sessionId: string | null;
  keyRejected: boolean;
}

export type FetchLike = (url: string, init: any) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2025-06-18', '2025-11-25'];
export const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
export const API_KEYS_URL = 'https://transcribe.so/settings/api-keys';

// Server-defined JSON-RPC error codes (the -32000..-32099 range).
export const ERR_KEY_REJECTED = -32001;
export const ERR_RATE_LIMITED = -32002;
export const ERR_UPSTREAM = -32003;

const MISSING_KEY_TEXT =
  `transcribe.so needs an API key for this. Create one at ${API_KEYS_URL}, set TRANSCRIBE_API_KEY ` +
  `in this MCP server's environment and restart it.`;
const REJECTED_KEY_TEXT =
  `transcribe.so did not accept TRANSCRIBE_API_KEY. Check or create a key at ${API_KEYS_URL}, ` +
  `update this MCP server's environment and restart it.`;
// An answer that does not say whether the server acted: a paid call may already have started.
const MAYBE_SENT_TEXT =
  'The request may have reached transcribe.so. Before repeating a call that starts paid work, ' +
  'check listTranscriptions or repeat it with the same idempotency_key.';

export function resolveProxyConfig(
  env: Record<string, string | undefined>,
  allowCustomHost: boolean
): { ok: true; config: ProxyConfig } | { ok: false; message: string } {
  const rawUrl = (env.TRANSCRIBE_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
  if (rawUrl !== DEFAULT_API_URL) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, message: 'TRANSCRIBE_API_URL is not a valid URL.' };
    }
    if (parsed.origin !== DEFAULT_API_URL && !allowCustomHost) {
      return {
        ok: false,
        message: `Refusing to send your API key to ${parsed.origin} (non-default or non-https host). Pass --allow-custom-host if this is intentional.`,
      };
    }
  }
  const key = (env.TRANSCRIBE_API_KEY || '').trim();
  if (key && !/^[\x21-\x7e]+$/.test(key)) {
    return { ok: false, message: 'TRANSCRIBE_API_KEY contains spaces or control characters.' };
  }
  return { ok: true, config: { apiKey: key || null, endpoint: `${rawUrl}/mcp` } };
}

export function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcMessage {
  const error: JsonRpcMessage['error'] = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function rpcResult(id: JsonRpcId, result: unknown): JsonRpcMessage {
  return { jsonrpc: '2.0', id, result };
}

export type MessageKind = 'request' | 'notification' | 'response' | 'invalid';

export function classify(msg: unknown): MessageKind {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return 'invalid';
  const m = msg as JsonRpcMessage;
  if (typeof m.method === 'string') {
    if (m.id === undefined) return 'notification';
    return typeof m.id === 'string' || typeof m.id === 'number' ? 'request' : 'invalid';
  }
  if ('result' in m || 'error' in m) return 'response';
  return 'invalid';
}

export function negotiateProtocol(requested: unknown): string {
  return typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : DEFAULT_PROTOCOL_VERSION;
}

export function keylessInitialize(params: any, reason: 'missing' | 'rejected'): Record<string, unknown> {
  const lead = reason === 'missing' ? MISSING_KEY_TEXT : REJECTED_KEY_TEXT;
  const tail = typeof snapshot.instructions === 'string' && snapshot.instructions ? `\n\n${snapshot.instructions}` : '';
  return {
    protocolVersion: negotiateProtocol(params && params.protocolVersion),
    capabilities: snapshot.capabilities,
    serverInfo: { name: snapshot.serverInfo.name, version: snapshot.serverInfo.version },
    instructions: `Tools are listed, but calls return a setup message until a key works. ${lead}${tail}`,
  };
}

// A request answered without the hosted server: no key, or a key the server refused at initialize.
export function keylessResponse(msg: JsonRpcMessage, reason: 'missing' | 'rejected'): JsonRpcMessage {
  const id = msg.id as JsonRpcId;
  switch (msg.method) {
    case 'initialize':
      return rpcResult(id, keylessInitialize(msg.params, reason));
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: snapshot.tools });
    case 'tools/call':
      return rpcResult(id, {
        content: [{ type: 'text', text: reason === 'missing' ? MISSING_KEY_TEXT : REJECTED_KEY_TEXT }],
        isError: true,
      });
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

// Every JSON-RPC message in an HTTP body: one JSON object, a JSON array, or the data of each SSE
// event. Null when the body is not JSON-RPC at all (an HTML error page, a REST error envelope).
export function parseRpcBody(contentType: string | null, text: string): JsonRpcMessage[] | null {
  const isRpc = (v: unknown) => !!v && typeof v === 'object' && (v as JsonRpcMessage).jsonrpc === '2.0';
  const fromJson = (raw: string): JsonRpcMessage[] | null => {
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
    const list = Array.isArray(v) ? v : [v];
    return list.length > 0 && list.every(isRpc) ? (list as JsonRpcMessage[]) : null;
  };
  if ((contentType || '').toLowerCase().includes('text/event-stream')) {
    const out: JsonRpcMessage[] = [];
    for (const event of text.replace(/\r\n/g, '\n').split(/\n\n+/)) {
      const data = event
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data.trim()) continue;
      const parsed = fromJson(data);
      if (!parsed) return null;
      out.push(...parsed);
    }
    return out.length > 0 ? out : null;
  }
  return fromJson(text);
}

function serverMessage(text: string): string | undefined {
  try {
    const v = JSON.parse(text);
    const m = v && v.error && v.error.message;
    return typeof m === 'string' ? m.slice(0, 500) : undefined;
  } catch {
    return undefined;
  }
}

// The answer to one forwarded request, holding the invariant: exactly one message carries the
// request's id. A 2xx JSON-RPC body that answers the id is relayed as is; anything else (401/403,
// 429, 5xx, an HTML page, a body with id null) becomes an error with the request's id.
export function mapHttpResponse(
  id: JsonRpcId,
  status: number,
  contentType: string | null,
  retryAfter: string | null,
  text: string
): JsonRpcMessage[] {
  if (status >= 200 && status < 300) {
    const msgs = parseRpcBody(contentType, text) || [];
    const answer = msgs.find((m) => m.id === id && ('result' in m || 'error' in m));
    if (answer) return [...msgs.filter((m) => classify(m) === 'notification'), answer];
    return [rpcError(id, ERR_UPSTREAM, `transcribe.so sent an unexpected answer (HTTP ${status}). ${MAYBE_SENT_TEXT}`, { status })];
  }
  const detail = serverMessage(text);
  // A 403 HTML page comes from the network edge, not from the key check.
  if (status === 401 || (status === 403 && isJson(text))) {
    return [rpcError(id, ERR_KEY_REJECTED, REJECTED_KEY_TEXT, { status })];
  }
  if (status === 429) {
    const data: Record<string, unknown> = { status };
    if (retryAfter) data.retry_after = retryAfter;
    if (detail) data.server_message = detail;
    const wait = retryAfter ? ` Retry after ${retryAfter} seconds.` : '';
    return [rpcError(id, ERR_RATE_LIMITED, `transcribe.so rate-limited this request (HTTP 429).${wait}`, data)];
  }
  const data: Record<string, unknown> = { status };
  if (detail) data.server_message = detail;
  return [rpcError(id, ERR_UPSTREAM, `transcribe.so answered HTTP ${status}. ${MAYBE_SENT_TEXT}`, data)];
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

async function forward(msg: JsonRpcMessage, config: ProxyConfig, state: ProxyState, fetchImpl: FetchLike) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${config.apiKey}`,
    'user-agent': `transcribe-so-cli/${CLI_VERSION} mcp-stdio`,
  };
  if (state.protocolVersion) headers['mcp-protocol-version'] = state.protocolVersion;
  if (state.sessionId) headers['mcp-session-id'] = state.sessionId;
  let res;
  try {
    res = await fetchImpl(config.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
      redirect: 'error',
    });
  } catch {
    // Never relay the exception text: a malformed header can quote the key back.
    return {
      status: 0,
      messages: [rpcError(msg.id as JsonRpcId, ERR_UPSTREAM, `Could not reach transcribe.so, or the connection dropped. ${MAYBE_SENT_TEXT}`)],
    };
  }
  const sid = res.headers.get('mcp-session-id');
  if (sid) state.sessionId = sid;
  const text = await res.text().catch(() => '');
  return {
    status: res.status,
    messages: mapHttpResponse(msg.id as JsonRpcId, res.status, res.headers.get('content-type'), res.headers.get('retry-after'), text),
  };
}

// One stdin line in, the messages to write out. Pure apart from fetchImpl, so tests drive it.
// A batch (2025-03-26) is answered element by element, one line per answer.
export async function handleLine(
  line: string,
  config: ProxyConfig,
  state: ProxyState,
  fetchImpl: FetchLike
): Promise<JsonRpcMessage[]> {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return [rpcError(null, -32700, 'Parse error')];
  }
  if (Array.isArray(msg)) {
    if (msg.length === 0) return [rpcError(null, -32600, 'Invalid request')];
    const answers = await Promise.all(msg.map((m) => handleMessage(m, config, state, fetchImpl)));
    return answers.flat();
  }
  return handleMessage(msg, config, state, fetchImpl);
}

async function handleMessage(
  msg: unknown,
  config: ProxyConfig,
  state: ProxyState,
  fetchImpl: FetchLike
): Promise<JsonRpcMessage[]> {
  const kind = classify(msg);
  if (kind === 'notification' || kind === 'response') return [];
  if (kind === 'invalid') {
    const id = msg && typeof msg === 'object' ? (msg as JsonRpcMessage).id : undefined;
    return typeof id === 'string' || typeof id === 'number' ? [rpcError(id, -32600, 'Invalid request')] : [];
  }
  const req = msg as JsonRpcMessage;
  if (!config.apiKey) return [keylessResponse(req, 'missing')];
  if (req.method === 'ping') return [rpcResult(req.id as JsonRpcId, {})];
  if (state.keyRejected) return [keylessResponse(req, 'rejected')];

  const { messages } = await forward(req, config, state, fetchImpl);
  if (req.method === 'initialize') {
    if (messages.length === 1 && messages[0].error && messages[0].error.code === ERR_KEY_REJECTED) {
      state.keyRejected = true;
      return [keylessResponse(req, 'rejected')];
    }
    const answer = messages.find((m) => m.id === req.id);
    const version = answer && answer.result && answer.result.protocolVersion;
    if (typeof version === 'string') state.protocolVersion = version;
  }
  return messages;
}

function requestIdOf(line: string): string | number | null {
  try {
    const m = JSON.parse(line);
    return m && typeof m.method === 'string' && (typeof m.id === 'string' || typeof m.id === 'number') ? m.id : null;
  } catch {
    return null;
  }
}

export async function mcpStdio(argv: { allowCustomHost?: boolean }): Promise<void> {
  const resolved = resolveProxyConfig(process.env, !!argv.allowCustomHost);
  if (!resolved.ok) {
    process.stderr.write(`transcribe-so mcp: ${resolved.message}\n`);
    process.exit(2);
  }
  const config = resolved.config;
  if (!config.apiKey) {
    process.stderr.write(
      `transcribe-so mcp: TRANSCRIBE_API_KEY is not set, so tools are listed but calls return a setup message. Create a key at ${API_KEYS_URL}.\n`
    );
  }
  const state: ProxyState = { protocolVersion: null, sessionId: null, keyRejected: false };
  const fetchImpl = fetch as unknown as FetchLike;
  const inflight = new Set<Promise<void>>();

  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err && err.code === 'EPIPE') process.exit(0);
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0));

  const write = (m: JsonRpcMessage) => {
    process.stdout.write(JSON.stringify(m) + '\n');
  };
  const dispatch = (line: string) => {
    const p = handleLine(line, config, state, fetchImpl)
      .then((msgs) => msgs.forEach(write))
      .catch(() => {
        process.stderr.write('transcribe-so mcp: internal error while handling a message\n');
        const id = requestIdOf(line);
        if (id !== null) write(rpcError(id, -32603, 'Internal error'));
      });
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  };

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line.trim()) dispatch(line);
    }
  });
  await new Promise<void>((resolve) => process.stdin.on('end', () => resolve()));
  if (buffer.trim()) dispatch(buffer.replace(/\r$/, ''));
  await Promise.allSettled([...inflight]);
}
