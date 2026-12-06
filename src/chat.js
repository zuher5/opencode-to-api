import { config } from './config.js';
import { bridgeFetch } from './bridge.js';
import { findModel, getAliveCatalog, recordModelSuccess, recordModelFailure } from './catalog/discovery.js';
import { kiloHeaders } from './adapters/kilo.js';
import { relayFetch, responseVia } from './proxy/relay.js';
import { checkRateLimit } from './proxy/rate-limit.js';
import { upstreamHealth, recordUpstreamFailure, describeCooldown } from './proxy/upstream-health.js';
import { pipeUpstreamStream, aggregateStreamToResponse } from './proxy/stream.js';
import { sendJsonError } from './utils/errors.js';
import { log } from './utils/logger.js';

export async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error();
    return body;
  } catch {
    throw Object.assign(new Error('Malformed JSON request body'), { status: 400 });
  }
}

function selectModel(id) {
  if (id !== 'auto') return findModel(id);
  const verified = getAliveCatalog().filter(model => model.status === 'verified');
  // Explicit models never switch silently. "auto" selects only a verified model.
  return verified.find(model => model.id === 'big-pickle') || verified.find(model => model.source === 'opencode') || verified[0];
}

export async function handleChat(req, res) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendJsonError(res, err.status || 400, err.message, 'invalid_request_error'); }
  if (typeof body.model !== 'string' || !body.model.trim()) {
    return sendJsonError(res, 400, "Missing required 'model' parameter", 'invalid_request_error');
  }
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.some(m => !m || typeof m !== 'object' || !['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(m.role))) {
    return sendJsonError(res, 400, "'messages' must be a non-empty array of chat messages", 'invalid_request_error');
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    return sendJsonError(res, 400, "'stream' must be a boolean", 'invalid_request_error');
  }
  for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    if (body[field] !== undefined && (!Number.isSafeInteger(body[field]) || body[field] <= 0)) {
      return sendJsonError(res, 400, `'${field}' must be a positive integer`, 'invalid_request_error');
    }
  }
  const model = selectModel(body.model);
  if (!model) return sendJsonError(res, 404, `Model '${body.model}' is unavailable; refresh /v1/models`, 'invalid_request_error', 'model_not_found');
  body.model = model.id;
  const upstream = model.source === 'kilo' ? 'kilo' : 'opencode';
  const ip = (req.socket?.remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
  const rate = checkRateLimit(ip, upstream);
  if (!rate.allowed) {
    const sec = Math.max(1, Math.ceil((rate.resetAt - Date.now()) / 1000));
    res.setHeader('Retry-After', String(sec));
    return sendJsonError(res, 429, `${upstream} rate limit exceeded. Try again in ${sec}s`, 'rate_limit_error', 'rate_limit_exceeded');
  }
  upstreamHealth.prune();
  const cooldown = upstreamHealth.cooldown(upstream, model.id);
  if (cooldown) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((cooldown.until - Date.now()) / 1000))));
    return sendJsonError(res, cooldown.kind === 'ip-flagged' ? 503 : 429, describeCooldown(cooldown), 'rate_limit_error', cooldown.kind === 'ip-flagged' ? 'egress_ip_flagged' : 'upstream_throttled');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Upstream request timed out')), config.timeoutMs);
  timeout.unref?.();
  const onDisconnect = () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected')); };
  req.once('aborted', onDisconnect);
  res.once('close', onDisconnect);
  const cleanup = () => {
    clearTimeout(timeout);
    req.off('aborted', onDisconnect);
    res.off('close', onDisconnect);
  };
  let streaming = false;
  try {
    const options = {
      method: 'POST',
      headers: upstream === 'kilo' ? kiloHeaders() : { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    };
    // Client stream preference is preserved. Bun alone adds gate fields and
    // budgets, chooses the upstream protocol, and folds SSE when necessary.
    const response = upstream === 'opencode'
      ? await bridgeFetch('chat/completions', options)
      : await relayFetch(config.kiloChatUrl, options);
    if (!response.ok) {
      const text = await response.text();
      const hint = response.headers.get('retry-after');
      const triage = recordUpstreamFailure({ upstream, model: model.id, status: response.status, body: text, retryAfter: hint, relayActive: upstream === 'kilo' && (responseVia.get(response) || 'direct') !== 'direct' });
      recordModelFailure(model.id, { status: response.status, body: text, kind: triage.kind });
      if (triage.cooldownMs > 0) res.setHeader('Retry-After', String(Math.ceil(triage.cooldownMs / 1000)));
      else if (hint) res.setHeader('Retry-After', hint);
      // Forward a structured upstream error without decorating it with payloads,
      // headers or local paths. Otherwise report only the status.
      let error;
      try { error = JSON.parse(text)?.error; } catch {}
      const message = typeof error?.message === 'string' ? error.message : `${upstream} upstream returned HTTP ${response.status}`;
      return sendJsonError(res, response.status, message, typeof error?.type === 'string' ? error.type : 'api_error', typeof error?.code === 'string' ? error.code : 'upstream_error');
    }
    const verified = () => { upstreamHealth.recordSuccess(upstream, model.id); recordModelSuccess(model.id); };
    const type = response.headers.get('content-type') || '';
    if (body.stream && type.includes('text/event-stream') && response.body) {
      streaming = true;
      pipeUpstreamStream(response.body, res, req, response.status, null, { onComplete: verified, onError: () => recordModelFailure(model.id, { status: 502, kind: 'stream_error' }), onClose: cleanup });
      return;
    }
    let completion;
    if (type.includes('text/event-stream') && response.body) {
      completion = await aggregateStreamToResponse(response.body, model.id);
    } else {
      completion = await response.json();
      if (completion.error) throw new Error('Upstream returned an error in a successful response');
    }
    if (completion.object !== 'chat.completion' || !completion.choices?.length) throw new Error('Invalid Chat Completions response');
    verified();
    if (body.stream) {
      // A JSON-only compatible upstream is framed as proper chat SSE.
      const choice = completion.choices[0];
      const base = { id: completion.id, object: 'chat.completion.chunk', created: completion.created, model: completion.model || model.id };
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: choice.message, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }], usage: completion.usage })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    const json = JSON.stringify(completion);
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json), 'access-control-allow-origin': '*' });
    return res.end(json);
  } catch (err) {
    if (res.destroyed) return;
    const timedOut = controller.signal.aborted && !req.aborted;
    recordModelFailure(model.id, { status: timedOut ? 504 : 502, kind: timedOut ? 'timeout' : 'transport' });
    log('warn', 'Chat request failed', { model: model.id, upstream, kind: timedOut ? 'timeout' : 'transport' });
    return sendJsonError(res, timedOut ? 504 : 502, timedOut ? 'Upstream request timed out' : 'Upstream chat service is unavailable', 'api_error', timedOut ? 'upstream_timeout' : 'upstream_unavailable');
  } finally { if (!streaming) cleanup(); }
}
