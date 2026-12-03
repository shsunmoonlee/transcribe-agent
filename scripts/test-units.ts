// Unit tests for the pure mapping/parsing helpers. No test framework: this
// repo's scripts are plain tsx entrypoints (see check-api-coverage.ts), and
// adding a runner would add a devDependency for five assertions.
// Run: pnpm run test   (npx -y tsx scripts/test-units.ts)

import assert from 'assert';
import { ApiError, exitCodeFor } from '../src/api';
import {
  CAPTION_DESTINATION_NAMES,
  CAPTION_VARIANTS,
  captionFormatFor,
  isWaitableNotReady,
  notReadyRecovery,
} from '../src/catalog';
import { buildCreateBody, resolveRunCeiling } from '../src/commands/core';
import { EXIT } from '../src/config';
import {
  ERR_KEY_REJECTED,
  ERR_RATE_LIMITED,
  ERR_UPSTREAM,
  classify,
  handleLine,
  mapHttpResponse,
  negotiateProtocol,
  parseRpcBody,
  resolveProxyConfig,
  type FetchLike,
  type ProxyConfig,
  type ProxyState,
} from '../src/commands/mcp';

let failures = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures++;
    console.error(`  FAIL ${name}: ${(err as Error).message}`);
  }
}

function envelope(code: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ error: { code, message: 'x', ...extra } });
}

console.log('catalog');

test('instagram is the only destination whose wire format differs', () => {
  assert.strictEqual(captionFormatFor('instagram'), 'instagram_caption');
  for (const name of CAPTION_DESTINATION_NAMES) {
    if (name === 'instagram') continue;
    assert.strictEqual(captionFormatFor(name), name, `${name} should be identity`);
  }
});

test('linkedin is a real destination and cta-capable variants are present', () => {
  assert.ok(CAPTION_DESTINATION_NAMES.includes('linkedin'));
  assert.ok(CAPTION_VARIANTS.includes('quoted_sections'));
  assert.ok(CAPTION_VARIANTS.includes('highlights'));
});

test('an unknown destination throws and names the valid set', () => {
  assert.throws(() => captionFormatFor('tiktok'), /instagram/);
});

test('only transcription_processing is waitable', () => {
  assert.strictEqual(isWaitableNotReady('transcription_processing'), true);
  for (const reason of [
    'transcription_failed',
    'transcription_cancelled',
    'not_started',
    'artifact_missing',
    undefined,
  ]) {
    assert.strictEqual(isWaitableNotReady(reason), false, `${reason} must not wait`);
  }
});

test('every not_ready reason gets a distinct recovery line', () => {
  const lines = new Set(
    [
      'transcription_processing',
      'transcription_failed',
      'transcription_cancelled',
      'not_started',
      'artifact_missing',
    ].map((r) => notReadyRecovery(r, 42))
  );
  assert.strictEqual(lines.size, 5);
});

console.log('exit codes');

test('max_charge_exceeded is exit 7, not the generic payment exit 4', () => {
  const err = new ApiError(402, envelope('max_charge_exceeded', { charge_usd: 3, max_charge_usd: 1 }), null);
  assert.strictEqual(exitCodeFor(err), EXIT.MAX_CHARGE);
  assert.notStrictEqual(EXIT.MAX_CHARGE, EXIT.PAYMENT);
});

test('the pre-0.2.0 exit codes are unchanged', () => {
  assert.deepStrictEqual(
    { OK: EXIT.OK, ERROR: EXIT.ERROR, USAGE: EXIT.USAGE, AUTH: EXIT.AUTH, PAYMENT: EXIT.PAYMENT, TRANSIENT: EXIT.TRANSIENT, BUDGET: EXIT.BUDGET },
    { OK: 0, ERROR: 1, USAGE: 2, AUTH: 3, PAYMENT: 4, TRANSIENT: 5, BUDGET: 6 }
  );
});

test('insufficient_funds still maps to payment (exit 4)', () => {
  assert.strictEqual(exitCodeFor(new ApiError(402, envelope('insufficient_funds'), null)), EXIT.PAYMENT);
});

test('rate_limited WITH a Retry-After stays transient (exit 5)', () => {
  const err = new ApiError(429, envelope('rate_limited', { message: 'slow down' }), 30);
  assert.strictEqual(exitCodeFor(err), EXIT.TRANSIENT);
});

test('rate_limited with NO Retry-After is a plain error (exit 1), not a retry loop', () => {
  // The regeneration cap: "Regeneration limit reached (10). Re-transcribe to
  // reset." 429, no Retry-After, and it never frees up on its own.
  const err = new ApiError(429, envelope('rate_limited'), null);
  assert.strictEqual(exitCodeFor(err), EXIT.ERROR);
  assert.notStrictEqual(exitCodeFor(err), EXIT.TRANSIENT);
});

test('ApiError exposes the not_ready reason', () => {
  const err = new ApiError(409, envelope('not_ready', { reason: 'artifact_missing' }), null);
  assert.strictEqual(err.reason, 'artifact_missing');
});

console.log('request bodies');

test('max_charge_usd is sent on create but never on a quote', () => {
  const argv = { source: 'youtube', url: 'https://youtu.be/x', maxChargeUsd: 2 };
  assert.strictEqual((buildCreateBody(argv, true) as any).max_charge_usd, 2);
  assert.ok(!('max_charge_usd' in buildCreateBody(argv)));
});

test('a zero ceiling survives the body builder (0 is meaningful: plan-covered only)', () => {
  const body = buildCreateBody({ source: 'youtube', url: 'u', maxChargeUsd: 0 }, true) as any;
  assert.strictEqual(body.max_charge_usd, 0);
});

test('run sends --max-usd as the server ceiling by default', () => {
  assert.strictEqual(resolveRunCeiling({ maxUsd: 2, serverCeiling: true }), 2);
});

test('an explicit --max-charge-usd beats --max-usd', () => {
  assert.strictEqual(resolveRunCeiling({ maxUsd: 2, maxChargeUsd: 5, serverCeiling: true }), 5);
});

test('--no-server-ceiling sends nothing', () => {
  assert.strictEqual(resolveRunCeiling({ maxUsd: 2, maxChargeUsd: 5, serverCeiling: false }), undefined);
});

const pending: Array<Promise<void>> = [];
function testAsync(name: string, fn: () => Promise<void>): void {
  pending.push(
    fn().then(
      () => console.log(`  ok  ${name}`),
      (err) => {
        failures++;
        console.error(`  FAIL ${name}: ${(err as Error).message}`);
      }
    )
  );
}

console.log('mcp stdio');

const KEY = 'tsk_live_unit_test_key';
const keyed: ProxyConfig = { apiKey: KEY, endpoint: 'https://transcribe.so/mcp' };
const keyless: ProxyConfig = { apiKey: null, endpoint: 'https://transcribe.so/mcp' };
const fresh = (): ProxyState => ({ protocolVersion: null, sessionId: null, keyRejected: false });
const noNetwork: FetchLike = async () => {
  throw new Error('network call in a test that must make none');
};
type Call = { url: string; init: any };
type Answer = { status: number; body: string; type?: string; headers?: Record<string, string> };
function fakeFetch(answers: Answer[], calls: Call[]): FetchLike {
  return async (url, init) => {
    calls.push({ url, init });
    const a = answers.shift();
    if (!a) throw new Error('unexpected extra request');
    const headers: Record<string, string> = { 'content-type': a.type || 'application/json', ...(a.headers || {}) };
    return { status: a.status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => a.body };
  };
}
const line = (m: object) => JSON.stringify(m);

test('config: no key is allowed, default endpoint', () => {
  const r = resolveProxyConfig({}, false);
  assert.ok(r.ok);
  if (r.ok) assert.deepStrictEqual(r.config, { apiKey: null, endpoint: 'https://transcribe.so/mcp' });
});

test('config: custom host refused without the flag, allowed with it', () => {
  const env = { TRANSCRIBE_API_URL: 'https://example.com', TRANSCRIBE_API_KEY: KEY };
  const refused = resolveProxyConfig(env, false);
  assert.ok(!refused.ok);
  if (!refused.ok) assert.ok(!refused.message.includes(KEY));
  const allowed = resolveProxyConfig(env, true);
  assert.ok(allowed.ok && allowed.config.endpoint === 'https://example.com/mcp');
});

test('config: a key with a space or control character is refused without echoing it', () => {
  const r = resolveProxyConfig({ TRANSCRIBE_API_KEY: 'tsk_live_a b' }, false);
  assert.ok(!r.ok);
  if (!r.ok) assert.ok(!r.message.includes('tsk_live_a'));
  const trimmed = resolveProxyConfig({ TRANSCRIBE_API_KEY: `  ${KEY}\n` }, false);
  assert.ok(trimmed.ok && trimmed.config.apiKey === KEY);
});

test('classify by method and id', () => {
  assert.strictEqual(classify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), 'request');
  assert.strictEqual(classify({ jsonrpc: '2.0', method: 'notifications/initialized' }), 'notification');
  assert.strictEqual(classify({ jsonrpc: '2.0', id: 1, result: {} }), 'response');
  assert.strictEqual(classify({ jsonrpc: '2.0', id: null, method: 'x' }), 'invalid');
  assert.strictEqual(classify([1]), 'invalid');
});

test('protocol: known versions echo, unknown fall back to 2025-11-25', () => {
  assert.strictEqual(negotiateProtocol('2025-06-18'), '2025-06-18');
  assert.strictEqual(negotiateProtocol('2099-01-01'), '2025-11-25');
  assert.strictEqual(negotiateProtocol(undefined), '2025-11-25');
});

test('parseRpcBody: JSON, SSE events, and bodies that are not JSON-RPC', () => {
  assert.strictEqual(parseRpcBody('application/json', '{"jsonrpc":"2.0","id":1,"result":{}}')!.length, 1);
  const sse =
    'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n' +
    'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n';
  assert.strictEqual(parseRpcBody('text/event-stream', sse)!.length, 2);
  assert.strictEqual(parseRpcBody('text/html', '<html>524</html>'), null);
  assert.strictEqual(parseRpcBody('application/json', '{"error":{"code":"rate_limited","message":"x"}}'), null);
});

test('mapHttpResponse keeps exactly one answer per request id', () => {
  const ok = mapHttpResponse(7, 200, 'application/json', null, '{"jsonrpc":"2.0","id":7,"result":{"tools":[]}}');
  assert.deepStrictEqual(ok, [{ jsonrpc: '2.0', id: 7, result: { tools: [] } }]);
  const nullId = mapHttpResponse(7, 200, 'application/json', null, '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"x"}}');
  assert.strictEqual(nullId.length, 1);
  assert.strictEqual(nullId[0].id, 7);
  assert.strictEqual(nullId[0].error!.code, ERR_UPSTREAM);
  const auth = mapHttpResponse(7, 401, 'application/json', null, '{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Unauthorized"}}');
  assert.strictEqual(auth[0].id, 7);
  assert.strictEqual(auth[0].error!.code, ERR_KEY_REJECTED);
  const limited = mapHttpResponse(7, 429, 'application/json', '30', '{"error":{"code":"rate_limited","message":"Too many requests"}}');
  assert.strictEqual(limited[0].id, 7);
  assert.strictEqual(limited[0].error!.code, ERR_RATE_LIMITED);
  assert.deepStrictEqual(limited[0].error!.data, { status: 429, retry_after: '30', server_message: 'Too many requests' });
  const html = mapHttpResponse(7, 524, 'text/html', null, '<html>timeout</html>');
  assert.strictEqual(html[0].id, 7);
  assert.deepStrictEqual(html[0].error!.data, { status: 524 });
});

testAsync('keyless: every method answers locally with no network call', async () => {
  const s = fresh();
  const [init] = await handleLine(
    line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    keyless,
    s,
    noNetwork
  );
  assert.strictEqual(init.result.protocolVersion, '2025-06-18');
  assert.strictEqual(init.result.serverInfo.name, 'transcribe.so');
  assert.ok(init.result.capabilities.tools);
  assert.ok(String(init.result.instructions).includes('TRANSCRIBE_API_KEY'));
  const [list] = await handleLine(line({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), keyless, s, noNetwork);
  assert.ok(list.result.tools.length >= 20);
  assert.ok(list.result.tools.some((t: any) => t.name === 'transcribe' && t.inputSchema));
  const [call] = await handleLine(
    line({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'getAccount' } }),
    keyless,
    s,
    noNetwork
  );
  assert.strictEqual(call.result.isError, true);
  assert.ok(call.result.content[0].text.includes('https://transcribe.so/settings/api-keys'));
  assert.deepStrictEqual((await handleLine(line({ jsonrpc: '2.0', id: 4, method: 'ping' }), keyless, s, noNetwork))[0].result, {});
  assert.strictEqual(
    (await handleLine(line({ jsonrpc: '2.0', id: 5, method: 'resources/list' }), keyless, s, noNetwork))[0].error!.code,
    -32601
  );
  assert.deepStrictEqual(await handleLine(line({ jsonrpc: '2.0', method: 'notifications/initialized' }), keyless, s, noNetwork), []);
  assert.strictEqual((await handleLine('{not json', keyless, s, noNetwork))[0].error!.code, -32700);
  const batch = await handleLine(
    '[{"jsonrpc":"2.0","id":7,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"},{"jsonrpc":"2.0","id":8,"method":"tools/list"}]',
    keyless,
    s,
    noNetwork
  );
  assert.deepStrictEqual(batch.map((m) => m.id), [7, 8]);
  assert.strictEqual((await handleLine('[]', keyless, s, noNetwork))[0].error!.code, -32600);
});

test('config: plain http and other ports on transcribe.so need the flag too', () => {
  for (const url of ['http://transcribe.so', 'https://transcribe.so:8443', 'https://transcribe.so.example.com']) {
    assert.ok(!resolveProxyConfig({ TRANSCRIBE_API_URL: url, TRANSCRIBE_API_KEY: KEY }, false).ok, url);
  }
  const slash = resolveProxyConfig({ TRANSCRIBE_API_URL: 'https://transcribe.so/', TRANSCRIBE_API_KEY: KEY }, false);
  assert.ok(slash.ok && slash.config.endpoint === 'https://transcribe.so/mcp');
});

test('mapHttpResponse: a 403 page from the edge is not blamed on the key; duplicates are dropped', () => {
  const edge = mapHttpResponse(3, 403, 'text/html', null, '<html>Forbidden</html>');
  assert.strictEqual(edge[0].error!.code, ERR_UPSTREAM);
  const keyCheck = mapHttpResponse(3, 403, 'application/json', null, '{"error":{"code":"forbidden","message":"scope"}}');
  assert.strictEqual(keyCheck[0].error!.code, ERR_KEY_REJECTED);
  const sse =
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n' +
    'data: {"jsonrpc":"2.0","id":3,"result":{"a":1}}\n\n' +
    'data: {"jsonrpc":"2.0","id":3,"result":{"a":2}}\n\n' +
    'data: {"jsonrpc":"2.0","id":99,"result":{}}\n\n';
  const out = mapHttpResponse(3, 200, 'text/event-stream', null, sse);
  assert.deepStrictEqual(out.map((m) => [m.id, m.method]), [[undefined, 'notifications/progress'], [3, undefined]]);
  assert.deepStrictEqual(out[1].result, { a: 1 });
});

test('ambiguous failures warn before repeating paid work instead of saying "try again"', () => {
  for (const m of [
    mapHttpResponse(1, 524, 'text/html', null, '<html></html>'),
    mapHttpResponse(1, 200, 'text/html', null, '<html></html>'),
  ]) {
    assert.ok(m[0].error!.message.includes('idempotency_key'));
    assert.ok(!/try again/i.test(m[0].error!.message));
  }
});

testAsync('keyed: a 403 page at initialize does not lock the session as a refused key', async () => {
  const s = fresh();
  const calls: Call[] = [];
  const f = fakeFetch([{ status: 403, type: 'text/html', body: '<html>Forbidden</html>' }], calls);
  const [init] = await handleLine(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), keyed, s, f);
  assert.strictEqual(init.error!.code, ERR_UPSTREAM);
  assert.strictEqual(s.keyRejected, false);
});

testAsync('keyed: a session id from the server is sent back on later requests', async () => {
  const s = fresh();
  const calls: Call[] = [];
  const f = fakeFetch(
    [
      { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25"}}', headers: { 'mcp-session-id': 'sess-1' } },
      { status: 200, body: '{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}' },
    ],
    calls
  );
  await handleLine(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), keyed, s, f);
  await handleLine(line({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), keyed, s, f);
  assert.strictEqual(calls[0].init.headers['mcp-session-id'], undefined);
  assert.strictEqual(calls[1].init.headers['mcp-session-id'], 'sess-1');
  assert.strictEqual(calls[1].init.headers['mcp-protocol-version'], '2025-11-25');
});

testAsync('keyed: forwards with the key, our User-Agent and the negotiated protocol; no redirects', async () => {
  const s = fresh();
  const calls: Call[] = [];
  const f = fakeFetch(
    [
      {
        status: 200,
        body: '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"transcribe.so","version":"1"}}}',
      },
      { status: 200, body: '{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}' },
    ],
    calls
  );
  await handleLine(
    line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-ai' } } }),
    keyed,
    s,
    f
  );
  const [list] = await handleLine(line({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), keyed, s, f);
  assert.deepStrictEqual(list.result, { tools: [] });
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.strictEqual(calls[0].init.redirect, 'error');
  assert.ok(/^transcribe-so-cli\/.+ mcp-stdio$/.test(calls[0].init.headers['user-agent']));
  assert.strictEqual(calls[0].init.headers['mcp-protocol-version'], undefined);
  assert.strictEqual(calls[1].init.headers['mcp-protocol-version'], '2025-06-18');
});

testAsync('keyed: ping and notifications stay local', async () => {
  const s = fresh();
  assert.deepStrictEqual((await handleLine(line({ jsonrpc: '2.0', id: 9, method: 'ping' }), keyed, s, noNetwork))[0].result, {});
  assert.deepStrictEqual(await handleLine(line({ jsonrpc: '2.0', method: 'notifications/initialized' }), keyed, s, noNetwork), []);
});

testAsync('keyed: a refused key at initialize falls back to the snapshot and explains on tools/call', async () => {
  const s = fresh();
  const calls: Call[] = [];
  const f = fakeFetch([{ status: 401, body: '{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Unauthorized"}}' }], calls);
  const [init] = await handleLine(line({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), keyed, s, f);
  assert.ok(init.result && init.result.serverInfo);
  assert.strictEqual(s.keyRejected, true);
  const [call] = await handleLine(
    line({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'getAccount' } }),
    keyed,
    s,
    noNetwork
  );
  assert.strictEqual(call.result.isError, true);
  assert.ok(call.result.content[0].text.includes('did not accept'));
});

testAsync('keyed: a fetch failure answers the request id without echoing the error text', async () => {
  const s = fresh();
  const failing: FetchLike = async () => {
    throw new Error(`Headers.append: "Bearer ${KEY}" is an invalid header value.`);
  };
  const [out] = await handleLine(line({ jsonrpc: '2.0', id: 'a', method: 'tools/list' }), keyed, s, failing);
  assert.strictEqual(out.id, 'a');
  assert.strictEqual(out.error!.code, ERR_UPSTREAM);
  assert.ok(!JSON.stringify(out).includes(KEY));
});

Promise.all(pending).then(() => {
  if (failures > 0) {
    console.error(`\n${failures} test(s) failed`);
    process.exit(1);
  }
  console.log('\nall unit tests passed');
});
