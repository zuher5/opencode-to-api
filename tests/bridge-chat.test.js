import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer, stopServer } from '../src/server.js';
import { config } from '../src/config.js';
import { getLocalApiKey } from '../src/auth/local-auth.js';
import { getRegistrySnapshot, refreshCatalogCache } from '../src/catalog/discovery.js';
import { upstreamHealth } from '../src/proxy/upstream-health.js';

const completion = { id: 'chatcmpl-contract', object: 'chat.completion', created: 1, model: 'big-pickle', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
const validStream = `data: ${JSON.stringify({ ...completion, choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ ...completion, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;

test('Bun bridge chat contract, readiness, cancellation and stream failures', async t => {
  let mode = 'json', hits = 0, captured;
  let notifyPending, notifyCancelled;
  const pending = new Promise(resolve => { notifyPending = resolve; });
  const cancelled = new Promise(resolve => { notifyCancelled = resolve; });
  const upstream = http.createServer(async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', provider: 'opencode-free-bridge', version: '2.4.0', runtime: mode === 'bad-runtime' ? 'node/v26' : 'bun/1.4.2' }));
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'big-pickle' }] }));
    }
    hits++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    captured = JSON.parse(Buffer.concat(chunks));
    if (mode === 'wait') {
      res.on('close', notifyCancelled);
      notifyPending();
      return;
    }
    if (mode === 'stream' || mode === 'truncated' || mode === 'event-error') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mode === 'stream') return res.end(validStream);
      if (mode === 'event-error') return res.end('data: {"error":{"message":"bad upstream"}}\n\ndata: [DONE]\n\n');
      return res.end('data: {"choices":[{"delta":{"content":"partial"},"index":0}]}\n\n');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(completion));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const original = { bridge: config.opencodeBridgeUrl, timeout: config.timeoutMs };
  config.opencodeBridgeUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  config.timeoutMs = 4000;
  // Seed the bridge-only catalog from the fixture before readiness is judged.
  await refreshCatalogCache();
  const app = createServer();
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.address().port}`;
  const headers = { Authorization: `Bearer ${getLocalApiKey()}`, 'content-type': 'application/json' };
  const post = (body, endpoint = '/v1/chat/completions', extra = {}) => fetch(`${base}${endpoint}`, { method: 'POST', headers, body: JSON.stringify(body), ...extra });
  t.after(async () => {
    config.opencodeBridgeUrl = original.bridge; config.timeoutMs = original.timeout; upstreamHealth.reset();
    await stopServer(app);
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
  });
  await t.test('passes raw client payload to bridge once and preserves JSON completion', async () => {
    const body = { model: 'big-pickle', messages: [{ role: 'user', content: 'Call read' }], tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }], tool_choice: { type: 'function', function: { name: 'read' } }, max_tokens: 128, stream: false };
    const response = await post(body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), completion);
    assert.deepEqual(captured, body, 'no fingerprint tools, env/session fields, aliasing or budget added by opapi');
    assert.equal(getRegistrySnapshot().models.find(m => m.id === 'big-pickle').status, 'verified');
  });
  await t.test('public Responses and unknown model fail before contacting bridge', async () => {
    const before = hits;
    const response = await post({ model: 'big-pickle', input: 'OK' }, '/v1/responses');
    assert.equal(response.status, 501);
    assert.equal((await response.json()).error.code, 'responses_not_supported');
    const unknown = await post({ model: 'unknown-free', messages: [{ role: 'user', content: 'OK' }] });
    assert.equal(unknown.status, 404);
    assert.equal(hits, before);
  });
  await t.test('streams chat and preserves client stream preference', async () => {
    mode = 'stream';
    const response = await post({ model: 'big-pickle', messages: [{ role: 'user', content: 'OK' }], stream: true, max_tokens: 128 });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), validStream);
    assert.equal(captured.stream, true);
    assert.equal(captured.max_tokens, 128);
  });
  await t.test('nonstream aggregation rejects truncated or error events', async () => {
    for (mode of ['truncated', 'event-error']) {
      const response = await post({ model: 'big-pickle', messages: [{ role: 'user', content: 'OK' }], stream: false });
      assert.equal(response.status, 502);
      assert.equal((await response.json()).error.code, 'upstream_unavailable');
    }
  });
  await t.test('truncated streaming emits an error and never claims completion', async () => {
    mode = 'truncated';
    const response = await post({ model: 'big-pickle', messages: [{ role: 'user', content: 'OK' }], stream: true });
    const text = await response.text();
    assert.match(text, /upstream_stream_error/);
    assert.doesNotMatch(text, /\[DONE\]/);
  });
  await t.test('invalid runtime and stopped bridge fail readiness while liveness stays up', async () => {
    mode = 'bad-runtime';
    let response = await fetch(`${base}/health/ready`);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).dependencies.opencode.ready, false);
    assert.equal((await fetch(`${base}/health/live`)).status, 200);
    mode = 'json';
    response = await fetch(`${base}/health/ready`);
    assert.equal((await response.json()).dependencies.opencode.ready, true);
  });
  await t.test('client cancellation aborts pending upstream request', async () => {
    mode = 'wait';
    const controller = new AbortController();
    const response = post({ model: 'big-pickle', messages: [{ role: 'user', content: 'OK' }] }, undefined, { signal: controller.signal }).catch(error => error);
    await pending;
    controller.abort();
    await response;
    await Promise.race([cancelled, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Upstream was not cancelled')), 1500); timer.unref(); })]);
  });
  await t.test('unavailable bridge produces a controlled error and degraded readiness', async () => {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    const response = await post({ model: 'big-pickle', messages: [{ role: 'user', content: 'OK' }] });
    assert.equal(response.status, 502);
    assert.equal((await fetch(`${base}/health/ready`)).status, 503);
  });
});
