import { Readable, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { randomBytes } from 'node:crypto';
import { restoreToolAliases } from '../adapters/opencode-zen.js';

function parseData(line) {
  if (!line.startsWith('data:')) return null;
  const data = line.slice(5).trim();
  if (!data) return null;
  if (data === '[DONE]') return { done: true };
  return JSON.parse(data);
}

export function pipeUpstreamStream(stream, res, req, status = 200, aliases = null, hooks = {}) {
  const source = stream instanceof Readable ? stream : Readable.fromWeb(stream);
  const decoder = new StringDecoder('utf8');
  let carry = '';
  let done = false;
  let terminal = false;
  let hasChoice = false;
  let failed = false;
  let closed = false;
  const replaceAliases = text => aliases ? restoreToolAliases(text, aliases) : text;
  const inspect = line => {
    try {
      const event = parseData(line.trim());
      if (event?.done) done = true;
      if (event?.error) failed = true;
      if (event?.choices?.length) {
        hasChoice = true;
        if (event.choices.some(c => c.finish_reason != null)) terminal = true;
      }
    } catch { if (hooks.onComplete) failed = true; }
  };
  const filter = new Transform({
    transform(chunk, _encoding, callback) {
      carry += decoder.write(chunk);
      if (carry.length > 2 * 1024 * 1024) return callback(new Error('Upstream SSE line is too large'));
      const lines = carry.split('\n');
      carry = lines.pop() || '';
      for (const line of lines) {
        inspect(line);
        this.push(replaceAliases(line) + '\n');
      }
      callback();
    },
    flush(callback) {
      carry += decoder.end();
      if (carry) { inspect(carry); this.push(replaceAliases(carry)); }
      callback();
    },
  });
  const cleanup = () => {
    if (closed) return;
    closed = true;
    req.off('aborted', abort);
    res.off('close', abort);
    hooks.onClose?.();
  };
  const fail = () => {
    if (failed !== 'reported') { failed = 'reported'; hooks.onError?.(); }
    if (!res.writableEnded && !res.destroyed) {
      res.write(`data: ${JSON.stringify({ error: { message: 'Upstream chat stream was interrupted', type: 'api_error', code: 'upstream_stream_error' } })}\n\n`);
      res.end();
    }
    cleanup();
    if (!source.destroyed) source.destroy();
    if (!filter.destroyed) filter.destroy();
  };
  const abort = () => {
    if (!source.destroyed) source.destroy();
    if (!filter.destroyed) filter.destroy();
    cleanup();
  };
  if (!res.headersSent) res.writeHead(status, {
    'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache',
    connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*',
  });
  req.once('aborted', abort);
  // IncomingMessage "close" also fires after a fully-read POST body. Observe
  // response close instead, so a healthy long-running stream is not cancelled.
  res.once('close', abort);
  source.once('error', fail);
  source.once('close', () => { if (!source.readableEnded && !closed) fail(); });
  filter.once('error', fail);
  filter.once('end', () => {
    if (hooks.onComplete && (failed || !hasChoice || !terminal || !done)) return fail();
    if (!failed) hooks.onComplete?.();
    if (!res.writableEnded) res.end();
    cleanup();
  });
  source.pipe(filter).pipe(res, { end: false });
}

export async function aggregateStreamToResponse(webStream, modelName, aliases = null) {
  const reader = webStream.getReader();
  const decoder = new TextDecoder();
  let id = `chatcmpl-${randomBytes(12).toString('hex')}`;
  let content = '', reasoning = '', buffer = '';
  let finishReason = null, usage = null, done = false, hasChoice = false;
  const toolCalls = [];
  const consume = line => {
    const parsed = parseData(line.trim());
    if (!parsed) return;
    if (parsed.done) { done = true; return; }
    if (parsed.error) throw new Error('Upstream SSE contained an error');
    if (parsed.id) id = parsed.id;
    if (parsed.usage) usage = parsed.usage;
    const choice = parsed.choices?.[0];
    if (!choice) return;
    hasChoice = true;
    if (choice.finish_reason != null) finishReason = choice.finish_reason;
    if (typeof choice.delta?.content === 'string') content += choice.delta.content;
    if (typeof choice.delta?.reasoning_content === 'string') reasoning += choice.delta.reasoning_content;
    if (typeof choice.delta?.reasoning === 'string') reasoning += choice.delta.reasoning;
    if (typeof choice.text === 'string') content += choice.text;
    for (const tc of choice.delta?.tool_calls || []) {
      const index = tc.index ?? 0;
      if (!Number.isSafeInteger(index) || index < 0 || index > 1024) throw new Error('Invalid tool-call index');
      toolCalls[index] ||= { id: tc.id || `call_${randomBytes(8).toString('hex')}`, type: 'function', function: { name: '', arguments: '' } };
      if (tc.id) toolCalls[index].id = tc.id;
      if (tc.function?.name) toolCalls[index].function.name += tc.function.name;
      if (tc.function?.arguments) toolCalls[index].function.arguments += tc.function.arguments;
    }
  };
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      buffer += decoder.decode(part.value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      if (buffer.length > 2 * 1024 * 1024) throw new Error('Upstream SSE line is too large');
      for (const line of lines) consume(line);
    }
    buffer += decoder.decode();
    if (buffer) consume(buffer);
    if (!hasChoice || !done || !finishReason) throw new Error('Incomplete upstream chat stream');
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally { reader.releaseLock(); }
  if (aliases) {
    for (const tc of toolCalls.filter(Boolean)) tc.function.name = restoreToolAliases(tc.function.name, aliases);
  }
  return {
    id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: modelName,
    choices: [{ index: 0, message: { role: 'assistant', content,
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(toolCalls.some(Boolean) ? { tool_calls: toolCalls.filter(Boolean) } : {}),
    }, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
}
