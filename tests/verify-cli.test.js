import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { assembleSse, orderModels, runVerify } from "../src/verify.js";

const ready = { status: 200, body: { status: "ready", dependencies: { opencode: { ready: true } }, catalog: {} } };
const answer = { status: 200, body: { choices: [{ message: { content: "OK" } }] } };

async function verify({ quick = false, readiness = ready, models = [{ id: "discovered-model" }], replies = {}, listedStatus = 200 } = {}) {
  const requests = [];
  const lines = [];
  const code = await runVerify({
    quick,
    detectPort: async () => {},
    log: (line) => lines.push(line),
    send: async (method, path, body) => {
      requests.push({ method, path, body });
      if (path === "/health/ready") return readiness;
      if (path === "/v1/models") return { status: listedStatus, body: { data: models } };
      assert.equal(path, "/v1/chat/completions", "only chat may be probed");
      assert.equal(method, "POST");
      assert.equal(body.stream, true, "verification always uses streaming");
      return replies[body.model] || answer;
    },
  });
  return { code, requests, output: lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "") };
}

const probes = (result) => result.requests.filter((request) => request.method === "POST").map((request) => request.body.model);

test("Verify CLI - assembleSse folds content, finish reason and usage", () => {
  const raw = [
    'data: {"choices":[{"delta":{"content":"function add(a, b) {"}}]}',
    'data: {"choices":[{"delta":{"content":" return a + b; }"}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"completion_tokens":12}}',
    "data: [DONE]",
  ].join("\n\n");
  const result = assembleSse(raw);
  assert.equal(result.choices[0].message.content, "function add(a, b) { return a + b; }");
  assert.equal(result.choices[0].finish_reason, "stop");
  assert.equal(result.usage.completion_tokens, 12);
});

test("Verify CLI - assembleSse preserves reasoning and stream errors", () => {
  const raw = [
    'data: {"choices":[{"delta":{"reasoning_content":"Let me "}}]}',
    'data: {"choices":[{"delta":{"reasoning":"calculate..."}}]}',
    'data: {"choices":[{"delta":{"content":"Answer: 42"}}]}',
  ].join("\n\n");
  const result = assembleSse(raw);
  assert.equal(result.choices[0].message.reasoning_content, "Let me calculate...");
  assert.equal(result.choices[0].message.content, "Answer: 42");
  assert.deepEqual(assembleSse(raw + '\n\ndata: {"error":{"code":"egress_ip_flagged","message":"Blocked"}}'), {
    error: { code: "egress_ip_flagged", message: "Blocked" },
  });
});

test("Verify CLI - ranks verified metadata before unknown models and prefers big-pickle within that tier", () => {
  const models = [
    { id: "unknown" },
    { id: "recent", last_success_at: "2026-01-03T00:00:00Z" },
    { id: "status-only", status: "verified" },
    { id: "big-pickle", last_success_at: "2026-01-01T00:00:00Z" },
    { id: "older", last_success_at: "2026-01-02T00:00:00Z" },
    { id: "availability-only", availability: "verified" },
  ];
  assert.deepEqual(orderModels(models).map((model) => model.id), ["big-pickle", "recent", "older", "status-only", "availability-only", "unknown"]);
  assert.equal(models[0].id, "unknown", "ranking does not mutate discovery order");
  assert.deepEqual(orderModels([{ id: "big-pickle" }, { id: "verified", status: "verified" }]).map((model) => model.id), ["verified", "big-pickle"]);
  assert.deepEqual(orderModels([null, {}, { id: "new-model" }, { id: "new-model" }]), [{ id: "new-model" }]);
});

for (const readiness of [
  { status: 503, body: { status: "degraded", dependencies: { opencode: { ready: false } } } },
  { status: 200, body: { status: "ready", dependencies: { opencode: { ready: false } } } },
  { status: 200, body: { status: "ok" } },
]) {
  test(`Verify CLI - stops before inference on unready dependency (${JSON.stringify(readiness)})`, async () => {
    const result = await verify({ readiness });
    assert.equal(result.code, 1);
    assert.deepEqual(result.requests.map((request) => request.path), ["/health/ready"]);
    assert.match(result.output, /not ready/);
    assert.match(result.output, /No chat probes were sent/);
  });
}

test("Verify CLI - quick checks use discovery metadata and report exactly one passing route", async () => {
  const result = await verify({ quick: true, models: [
    { id: "unknown" }, { id: "other", status: "verified" }, { id: "big-pickle", last_success_at: "2026-01-01T00:00:00Z" },
  ] });
  assert.equal(result.code, 0);
  assert.deepEqual(result.requests.slice(0, 2).map((request) => request.path), ["/health/ready", "/v1/models"]);
  assert.deepEqual(probes(result), ["big-pickle"]);
  assert.match(result.output, /1 passed, 0 failed, 0 blocked, 2 untested/);
  assert.match(result.output, /one chat route passed/);
  assert.match(result.output, /does not verify all models/);
  assert.doesNotMatch(result.output, /All listed chat routes passed/);
});

for (const quick of [true, false]) {
  test(`Verify CLI - prints partial failures even with a successful route (quick=${quick})`, async () => {
    const result = await verify({ quick, models: [{ id: "failed" }, { id: "newly-discovered" }, { id: "remaining" }], replies: {
      failed: { status: 502, body: { error: { message: "Upstream unavailable" } } },
    } });
    assert.equal(result.code, 0);
    assert.match(result.output, /Partial failures: failed \(failed: Upstream unavailable\)/);
    assert.match(result.output, quick ? /1 passed, 1 failed, 0 blocked, 1 untested/ : /2 passed, 1 failed, 0 blocked, 0 untested/);
    assert.match(result.output, quick ? /one chat route passed/ : /Partial success/);
    assert.doesNotMatch(result.output, /All listed chat routes passed/);
  });

  for (const status of [403, 429]) {
    test(`Verify CLI - stops all later probes after HTTP ${status} (quick=${quick})`, async () => {
      const result = await verify({ quick, models: [{ id: "blocked" }, { id: "do-not-probe" }], replies: {
        blocked: { status, body: { error: { message: "Upstream rejected request" } } },
      } });
      assert.equal(result.code, 2);
      assert.deepEqual(probes(result), ["blocked"]);
      assert.match(result.output, /0 passed, 0 failed, 1 blocked, 1 untested/);
      assert.match(result.output, /Stopping further probes/);
    });
  }
}

test("Verify CLI - preserves a passing route but reports subsequent upstream rejection", async () => {
  const result = await verify({ models: [{ id: "passes" }, { id: "blocked" }, { id: "untested" }], replies: {
    blocked: { status: 429, body: { error: { message: "Rate limit" } } },
  } });
  assert.equal(result.code, 0);
  assert.deepEqual(probes(result), ["passes", "blocked"]);
  assert.match(result.output, /1 passed, 0 failed, 1 blocked, 1 untested/);
  assert.match(result.output, /Partial success/);
});

test("Verify CLI - treats an SSE error delivered with HTTP 200 as a rejection", async () => {
  const result = await verify({ models: [{ id: "blocked" }, { id: "untested" }], replies: {
    blocked: { status: 200, body: assembleSse('data: {"error":{"code":"egress_ip_flagged","message":"IP blocked"}}\n\n') },
  } });
  assert.equal(result.code, 2);
  assert.deepEqual(probes(result), ["blocked"]);
});

test("Verify CLI - handles rejected credentials and empty discovery without inference", async () => {
  const rejected = await verify({ listedStatus: 401 });
  assert.equal(rejected.code, 1);
  assert.deepEqual(probes(rejected), []);
  assert.match(rejected.output, /API key rejected; set LOCAL_API_KEY/);
  const empty = await verify({ models: [] });
  assert.equal(empty.code, 1);
  assert.deepEqual(probes(empty), []);
  assert.match(empty.output, /no routable models/);
});

test("Verify CLI - reasoning without an answer fails verification", async () => {
  const result = await verify({ replies: {
    "discovered-model": { status: 200, body: { choices: [{ message: { reasoning_content: "Thinking..." } }] } },
  } });
  assert.equal(result.code, 1);
  assert.match(result.output, /0 passed, 1 failed/);
  assert.match(result.output, /thinking-only/);
});

test("Verify CLI - CLI transport authenticates and parses streamed chat against a local mock", async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer mock-session-key");
    let raw = "";
    for await (const part of req) raw += part;
    requests.push({ method: req.method, path: req.url, body: raw ? JSON.parse(raw) : null });
    if (req.url === "/health/ready") return res.end(JSON.stringify(ready.body));
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "mock-discovered-model", status: "verified" }] }));
    if (req.url === "/v1/chat/completions") {
      res.setHeader("Content-Type", "text/event-stream");
      return res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { stdout } = await promisify(execFile)(process.execPath, [new URL("../src/verify.js", import.meta.url).pathname, "--quick"], {
    env: { ...process.env, PORT: String(server.address().port), HOST: "127.0.0.1", LOCAL_API_KEY: "mock-session-key" },
    timeout: 10000,
  });
  assert.deepEqual(requests.map((request) => request.path), ["/health/ready", "/v1/models", "/v1/chat/completions"]);
  assert.equal(requests[2].body.stream, true);
  assert.equal(requests[2].body.model, "mock-discovered-model");
  assert.match(stdout, /one chat route passed/);
});

function stubElement() {
  const element = {
    value: "", textContent: "", hidden: false, innerHTML: "", style: {}, options: [],
    appendChild(child) { if (this === select) this.options.push(child); return child; },
    insertBefore(child) { if (this === select) this.options.unshift(child); return child; },
    addEventListener() {}, querySelector() { return stubElement(); }, classList: { add() {}, remove() {} },
  };
  return element;
}

let select;
async function dashboard(fetchImpl) {
  const html = await readFile(new URL("../src/web/index.html", import.meta.url), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const elements = new Map();
  select = stubElement();
  const context = vm.createContext({
    URL, Headers, AbortController, Response, console, JSON, Map, Math, Number, String, Date, Error,
    window: { location: { origin: "http://127.0.0.1:20129" } },
    document: {
      hidden: false,
      getElementById: (id) => {
        if (id === "model-select") return select;
        if (!elements.has(id)) elements.set(id, stubElement());
        return elements.get(id);
      },
      createElement: () => stubElement(),
      querySelectorAll: () => [],
    },
    setInterval() { return 1; }, clearInterval() {}, setTimeout() { return 1; }, clearTimeout() {}, fetch: fetchImpl,
  });
  new vm.Script(scripts.at(-1)[1]).runInContext(context);
  // Let the bootstrap promise chain resolve without waiting on timers.
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
  return { context, elements, html, script: scripts.at(-1)[1] };
}

test("Dashboard - opens directly, fetches dashboard routes and never sends a credential", async () => {
  const calls = [];
  const { html, script } = await dashboard(async (url, options) => {
    const path = new URL(url).pathname;
    calls.push({ path, options });
    const body = path === "/health/ready" ? { status: "ready", dependencies: { opencode: { ready: true } } }
      : path === "/api/catalog" ? { models: [{ id: "m1", name: "M1" }], fetchedAt: 1, refreshIntervalMs: 300000, stale: false, refreshing: false }
        : path === "/api/models" ? { object: "list", data: [{ id: "m1", status: "unverified" }] }
          : path === "/api/relay" ? { enabled: false, hits: 0, relays: [] }
            : path === "/api/proxy" ? { enabled: false }
              : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.ok(calls.some((call) => call.path === "/health/ready"));
  assert.ok(calls.some((call) => call.path === "/api/models"), "models come from the local dashboard route");
  assert.ok(calls.some((call) => call.path === "/api/relay"));
  assert.ok(calls.some((call) => call.path === "/api/proxy"));
  assert.equal(calls.some((call) => call.path.startsWith("/v1/")), false, "the browser never calls the keyed API directly");
  for (const { options } of calls) {
    assert.equal(options.headers.has("Authorization"), false);
    assert.equal(options.cache, "no-store");
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.redirect, "error");
  }
  for (const removed of ["login-panel", "api-key-input", "sessionStorage", "local-key-display", "activeKey"]) {
    assert.equal(html.includes(removed), false, removed);
  }
  assert.ok(!/\bsessionStorage\b|\blocalStorage\b/.test(script), "no browser credential storage");
});

test("Dashboard - a rejected dashboard request is a normal error, not a login form", async () => {
  const { html } = await dashboard(async () => new Response("{}", { status: 401 }));
  assert.equal(html.includes('id="login-panel"'), false);
  assert.equal(html.includes("apiFetch('/v1/"), false);
});

test("Service worker - never intercepts dashboard, API or readiness responses", async () => {
  const code = await readFile(new URL("../src/web/sw.js", import.meta.url), "utf8");
  const handlers = new Map();
  const context = vm.createContext({
    URL,
    self: { location: { origin: "http://127.0.0.1:20129" }, addEventListener: (event, handler) => handlers.set(event, handler) },
  });
  new vm.Script(code).runInContext(context);
  for (const path of ["/api/info", "/api/models", "/api/chat/completions", "/v1/models", "/health/ready", "/?key=secret", "/unlisted"]) {
    handlers.get("fetch")({ request: new Request("http://127.0.0.1:20129" + path), respondWith() { assert.fail(`must bypass cache: ${path}`); } });
  }
  handlers.get("fetch")({
    request: new Request("http://127.0.0.1:20129/", { headers: { Authorization: "Bearer secret" } }),
    respondWith() { assert.fail("requests carrying a key must bypass cache even for the public shell"); },
  });
});
