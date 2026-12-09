import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { sendJsonError } from './utils/errors.js';
import { validateLocalAuth } from './auth/local-auth.js';
import { getAliveCatalog, findModel, getRegistrySnapshot, refreshCatalogCache } from './catalog/discovery.js';
import { handleChat, readJsonBody } from './chat.js';
import { getReadiness } from './health.js';
import { upstreamHealth } from './proxy/upstream-health.js';
import { getRelayDetails, addRelay, removeRelay, setActiveRelay, setRelayEnabled } from './proxy/relay.js';
import { getProxyDetails, setProxyConfig } from './proxy/forward-proxy.js';
import { deployVercelRelay, deployCloudflareRelay } from './proxy/relay-deploy.js';

const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');
const methods = new Set(['GET', 'POST', 'OPTIONS', 'HEAD']);
let cachedHtml;

// The personal dashboard is deliberately unauthenticated, so it is restricted
// to requests that physically arrive over the loopback interface. `/v1/*`
// keeps the permanent API key for external clients.
const LOOPBACK = new Set(['127.0.0.1', '::1']);
function isLoopbackRequest(req) {
  const address = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
  return LOOPBACK.has(address);
}

function sendJson(res, status, value, cors = false) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store',
    ...(cors ? { 'access-control-allow-origin': '*' } : {}),
  });
  return res.end(body);
}

function adminRequestError(req) {
  try {
    const host = new URL(`http://${req.headers.host}`).hostname.toLowerCase();
    const allowed = new Set(['localhost', '127.0.0.1', '[::1]', config.host.toLowerCase(), ...config.adminAllowedHosts]);
    if (!allowed.has(host)) return 'Admin Host is not allowed';
    const origin = req.headers.origin;
    if (origin && new URL(origin).origin !== `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers.host}`) return 'Admin requests must use the same origin';
    if (req.headers['sec-fetch-site'] === 'cross-site') return 'Cross-site admin requests are forbidden';
    if (req.method === 'POST' && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return 'Admin writes require Content-Type: application/json';
  } catch { return 'Invalid admin Host or Origin'; }
  return null;
}

function publicRelayDetails() {  const details = getRelayDetails();
  const cleanUrl = value => {
    try { const url = new URL(value); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.href.replace(/\/$/, ''); }
    catch { return ''; }
  };
  return { ...details, url: cleanUrl(details.url), relays: details.relays.map(({ auth, ...relay }) => ({ ...relay, url: cleanUrl(relay.url), authConfigured: Boolean(auth) })) };
}

function modelJson(model) {
  return {
    id: model.id, object: 'model', created: 1700000000,
    owned_by: model.source === 'kilo' ? 'kilocode' : 'opencode',
    context_window: model.contextWindow, max_tokens: model.maxTokens, reasoning: model.reasoning,
    input: model.input, tools: model.tools, protocols: model.protocols,
    availability: model.status, status: model.status,
    last_success_at: model.lastSuccessAt, last_failure_at: model.lastFailureAt,
  };
}

async function adminRoute(pathname, req, res) {
  const method = req.method;
  if (method === 'GET' && pathname === '/api/info') return sendJson(res, 200, {
    status: 'ok', uptime: process.uptime(), modelsCount: getAliveCatalog().length,
    catalog: getRegistrySnapshot(), relay: publicRelayDetails(), cooldowns: upstreamHealth.snapshot(),
  });
  if (method === 'GET' && pathname === '/api/models') return sendJson(res, 200, { object: 'list', data: getAliveCatalog().map(modelJson) });
  if (method === 'GET' && pathname === '/api/catalog') return sendJson(res, 200, getRegistrySnapshot());
  if (method === 'GET' && pathname === '/api/relay') return sendJson(res, 200, publicRelayDetails());
  if (method === 'GET' && pathname === '/api/proxy') return sendJson(res, 200, getProxyDetails());
  if (method !== 'POST') return sendJsonError(res, 404, 'Admin endpoint not found', 'invalid_request_error');
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendJsonError(res, err.status || 400, err.message, 'invalid_request_error'); }
  try {
    if (pathname === '/api/catalog/refresh') {
      await refreshCatalogCache();
      return sendJson(res, 200, getRegistrySnapshot());
    }
    if (pathname === '/api/proxy') return sendJson(res, 200, setProxyConfig(body));
    if (pathname !== '/api/relay') return sendJsonError(res, 404, 'Admin endpoint not found', 'invalid_request_error');
    switch (body.action) {
      case 'toggle': setRelayEnabled(body.enabled); break;
      case 'add': addRelay(body.url, body.label, body.auth); break;
      case 'use': setActiveRelay(body.url); break;
      case 'remove': removeRelay(body.url); break;
      case 'deploy-vercel': {
        if (typeof body.token !== 'string' || !body.token.trim()) throw new Error('Missing Vercel token');
        const name = body.name || 'opencode-relay';
        const url = await deployVercelRelay(body.token.trim(), name);
        addRelay(url, `Vercel: ${name}`);
        setRelayEnabled(true);
        break;
      }
      case 'deploy-cloudflare': {
        if (typeof body.token !== 'string' || !body.token.trim()) throw new Error('Missing Cloudflare token');
        const name = body.name || 'opencode-relay';
        const deployed = await deployCloudflareRelay(body.token.trim(), name);
        addRelay(deployed.url, `Cloudflare: ${name}`, deployed.auth);
        setRelayEnabled(true);
        break;
      }
      default: throw new Error('Unknown relay action');
    }
    return sendJson(res, 200, publicRelayDetails());
  } catch (err) { return sendJsonError(res, 400, err.message, 'invalid_request_error'); }
}

export async function handleRequest(req, res) {
  const method = req.method || 'GET';
  if (!methods.has(method)) return sendJsonError(res, 405, 'Method not allowed', 'invalid_request_error');
  const rawUrl = req.url || '/';
  if (rawUrl.includes('..')) return sendJsonError(res, 403, 'Forbidden path', 'invalid_request_error');
  const pathname = new URL(rawUrl, 'http://localhost').pathname.replace(/\/+$/, '') || '/';
  res.setHeader('x-content-type-options', 'nosniff');
  if (method === 'OPTIONS') {
    if (pathname.startsWith('/api/')) {
      if (!isLoopbackRequest(req)) return sendJsonError(res, 403, 'Dashboard requests must arrive over loopback', 'invalid_request_error', 'loopback_required');
      const denied = adminRequestError({ ...req, method: 'OPTIONS' });
      if (denied) return sendJsonError(res, 403, denied, 'invalid_request_error', 'admin_origin_forbidden');
    }
    res.writeHead(204, {
      'access-control-allow-origin': pathname.startsWith('/api/') ? (req.headers.origin || `http://${req.headers.host}`) : '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS, HEAD',
      'access-control-allow-headers': 'Content-Type, Authorization, x-api-key', 'access-control-max-age': '86400',
    });
    return res.end();
  }
  if (method === 'GET' && ['/health/ready', '/v1/health/ready'].includes(pathname)) {
    const readiness = await getReadiness();
    return sendJson(res, readiness.status === 'ready' ? 200 : 503, readiness);
  }
  if (['/health', '/v1/health', '/health/live', '/v1/health/live'].includes(pathname) && ['GET', 'HEAD'].includes(method)) {
    return sendJson(res, 200, { status: 'ok', provider: 'opencode-to-api', pid: process.pid, check: 'liveness', readiness: '/health/ready', version: config.version,
      runtime: `node/${process.version}`, uptime: process.uptime(), modelsCount: getAliveCatalog().length });
  }
  if (method === 'GET' && ['/', '/gui', '/manifest.json', '/sw.js'].includes(pathname)) {
    const assets = {
      '/': ['index.html', 'text/html; charset=utf-8'], '/gui': ['index.html', 'text/html; charset=utf-8'],
      '/manifest.json': ['manifest.json', 'application/manifest+json'], '/sw.js': ['sw.js', 'application/javascript'],
    };
    const [file, type] = assets[pathname];
    try {
      const body = file === 'index.html' ? (cachedHtml && !config.debug ? cachedHtml : (cachedHtml = fs.readFileSync(path.join(webDir, file), 'utf8'))) : fs.readFileSync(path.join(webDir, file), 'utf8');
      res.writeHead(200, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-cache', ...(file === 'sw.js' ? { 'service-worker-allowed': '/' } : {}) });
      return res.end(body);
    } catch { return sendJsonError(res, 404, 'Web asset not found', 'not_found'); }
  }
  if (pathname.startsWith('/api/')) {
    // Dashboard routes never require the API key, but only loopback requests
    // may reach them. Browser writes must still be same-origin and JSON.
    if (!isLoopbackRequest(req)) return sendJsonError(res, 403, 'Dashboard requests must arrive over loopback', 'invalid_request_error', 'loopback_required');
    const denied = adminRequestError(req);
    if (denied) return sendJsonError(res, 403, denied, 'invalid_request_error', 'admin_origin_forbidden');
    res.setHeader('cache-control', 'no-store');
    if (method === 'POST' && pathname === '/api/chat/completions') return handleChat(req, res);
    return adminRoute(pathname, req, res);
  }
  if (pathname === '/v1' || pathname.startsWith('/v1/')) {
    const auth = validateLocalAuth(req);
    if (!auth.valid) return sendJsonError(res, 401, auth.message, 'authentication_error', 'invalid_api_key');
  }
  if (method === 'GET' && pathname === '/v1/status') return sendJson(res, 200, {
    status: 'active', models: getAliveCatalog().map(m => ({ ...modelJson(m), name: m.name, source: m.source })),
    relay: publicRelayDetails(), proxy: getProxyDetails(), catalog: getRegistrySnapshot(),
  }, true);
  if (method === 'GET' && pathname === '/v1/models') return sendJson(res, 200, { object: 'list', data: getAliveCatalog().map(modelJson) }, true);
  if (method === 'GET' && pathname.startsWith('/v1/models/')) {
    let id;
    try { id = decodeURIComponent(pathname.slice('/v1/models/'.length)); }
    catch { return sendJsonError(res, 400, 'Invalid model ID encoding', 'invalid_request_error'); }
    const model = findModel(id);
    return model ? sendJson(res, 200, modelJson(model), true) : sendJsonError(res, 404, `Model '${id}' not found`, 'invalid_request_error', 'model_not_found');
  }
  if (method === 'POST' && pathname === '/v1/responses') return sendJsonError(res, 501,
    'Responses API is not supported. Use /v1/chat/completions.', 'invalid_request_error', 'responses_not_supported');
  if (method === 'POST' && pathname === '/v1/chat/completions') return handleChat(req, res);
  return sendJsonError(res, 404, `Endpoint ${pathname} not found`, 'invalid_request_error');
}
