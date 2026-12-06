import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { CATALOG_BOOTSTRAP } from "../src/catalog/definitions.js";
import { getCacheFilePath, loadCatalogCache, saveCatalogCache } from "../src/catalog/cache.js";
import { initCatalog, getAliveCatalog, getRegistrySnapshot, findModel, modelsFromCache, refreshCatalogCache, recordModelSuccess, recordModelFailure, scheduleCatalogRefresh, stopCatalogRefresh, fetchOpenCodeCatalog, fetchKiloCatalog } from "../src/catalog/discovery.js";

const original = { ...config };
let dataDir;
let now;
let replies;
let calls;
const free = (extra = {}) => ({ cost: { input: 0, output: 0 }, ...extra });
const row = (id, extra = {}) => ({ id, ...free(extra) });
const urls = { metadata: "https://metadata.test/api.json", zen: "https://zen.test/v1/models", bridge: "http://127.0.0.1:29999/v1/models", kilo: "https://kilo.test/models" };
function bodyFor(key) {
  const value = replies[key];
  if (value instanceof Error) throw value;
  return new Response(JSON.stringify(value), { status: value === null ? 503 : 200, headers: { "content-type": "application/json" } });
}
function advertise(models, { zen = Object.keys(models).map((id) => ({ id })), bridge = Object.keys(models).map((id) => ({ id })), kilo = [] } = {}) {
  replies = { metadata: { opencode: { models } }, zen: { data: zen }, bridge: { data: bridge }, kilo: { data: kilo } };
}
function mockFetch(t, gate) {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const key = Object.keys(urls).find((key) => urls[key] === url);
    assert.ok(key, `Unexpected fetch: ${url}`);
    assert.ok(options.signal instanceof AbortSignal);
    calls.push({ key, url });
    if (gate) await gate;
    return bodyFor(key);
  });
}
beforeEach((t) => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-registry-"));
  Object.assign(config, { dataDir, catalogRefreshMs: 300000, catalogTimeoutMs: 10000, catalogMaxAgeMs: 900000, modelVerificationMaxAgeMs: 86400000, opencodeCatalogApi: urls.metadata, upstreamOpenCodeCatalog: "https://zen.test/v1", opencodeBridgeUrl: "http://127.0.0.1:29999/v1", kiloModelsUrl: urls.kilo });
  now = CATALOG_BOOTSTRAP.fetchedAt + 1000;
  t.mock.method(Date, "now", () => now);
  calls = [];
  advertise({});
  mockFetch(t);
});
afterEach(() => {
  stopCatalogRefresh();
  for (const key of Object.keys(config)) if (!(key in original)) delete config[key];
  Object.assign(config, original);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("refresh automatically adds unseen free models with unknown capabilities", async () => {
  advertise({ "not-in-any-definition": free({ family: "tomorrow" }) });
  await refreshCatalogCache();
  const model = findModel("not-in-any-definition");
  assert.ok(model);
  assert.equal(model.status, "unverified");
  assert.equal(model.lastSuccessAt, null);
  for (const field of ["reasoning", "contextWindow", "maxTokens", "input", "protocols"]) assert.equal(model[field], null);
  assert.equal(findModel("tomorrow").id, model.id);
  assert.equal(calls.length, 4, "discovery makes only catalog requests");
  assert.ok(calls.every(({ url }) => !url.includes("chat/completions")));
});

test("live metadata replaces stale limits and does not fabricate missing capabilities", async () => {
  advertise({ "deepseek-v4.1-flash-free": free({ limit: { context: 123456, output: 8765 } }) });
  await refreshCatalogCache();
  const model = findModel("deepseek-v4.1-flash-free");
  assert.equal(model.contextWindow, 123456);
  assert.equal(model.maxTokens, 8765);
  assert.equal(model.reasoning, null);
  assert.equal(model.input, null);
  assert.equal(model.toolCall, null);
  assert.equal(model.status, "verified", "metadata drift does not erase request success evidence");
});

test("success verifies an advertised model and persists across cache-only startup", async (t) => {
  advertise({ newcomer: free() });
  await refreshCatalogCache();
  const fetchedAt = getRegistrySnapshot().fetchedAt;
  now += 100;
  assert.equal(recordModelSuccess("newcomer"), true);
  assert.equal(recordModelSuccess("unknown"), false);
  assert.equal(findModel("newcomer").status, "verified");
  const cached = loadCatalogCache();
  assert.equal(cached.verification.newcomer.lastSuccessAt, now);
  assert.equal(cached.fetchedAt, fetchedAt, "request success does not refresh source metadata");
  assert.equal(modelsFromCache(cached).find((m) => m.id === "newcomer").status, "verified");
  assert.equal(fs.statSync(getCacheFilePath()).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dataDir), ["models-cache.json"]);

  const second = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-restart-"));
  t.after(() => fs.rmSync(second, { recursive: true, force: true }));
  fs.copyFileSync(getCacheFilePath(), path.join(second, "models-cache.json"));
  config.dataDir = second;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mockFetch(t, gate);
  const startup = await initCatalog();
  assert.equal(startup.find((m) => m.id === "newcomer").status, "verified");
  assert.equal(getRegistrySnapshot().refreshing, true);
  release();
  await refreshCatalogCache();
});

test("discovery failures retain last known models, verification, and source freshness", async () => {
  advertise({ working: free() });
  await refreshCatalogCache();
  recordModelSuccess("working");
  const cached = loadCatalogCache();
  now += 20000;
  replies = { metadata: null, zen: null, bridge: null, kilo: null };
  await refreshCatalogCache();
  const snapshot = getRegistrySnapshot();
  assert.equal(findModel("working").status, "verified");
  assert.equal(snapshot.fetchedAt, cached.fetchedAt);
  assert.equal(snapshot.lastAttemptAt, now);
  assert.equal(snapshot.stale, true);
  assert.match(snapshot.lastError, /metadata, zen, bridge, kilo/);
  const updated = loadCatalogCache();
  assert.equal(updated.sources.metadata.fetchedAt, cached.sources.metadata.fetchedAt);
  assert.equal(updated.sources.metadata.lastAttemptAt, now);
  assert.equal(updated.verification.working.lastSuccessAt, cached.verification.working.lastSuccessAt);
});

test("a valid empty live catalog stays empty and does not resurrect bootstrap models", async () => {
  await refreshCatalogCache();
  assert.deepEqual(getAliveCatalog(), []);
  assert.equal(findModel("big-pickle"), null);
  assert.equal(getRegistrySnapshot().models.find((m) => m.id === "big-pickle").status, "retired");
  assert.deepEqual(modelsFromCache(loadCatalogCache()), []);
  assert.equal(getRegistrySnapshot().lastError, null);
  assert.equal(getRegistrySnapshot().stale, false);
});

test("absence from one source does not retire a working model", async () => {
  advertise({ working: free() });
  await refreshCatalogCache();
  recordModelSuccess("working");
  now += 100;
  advertise({}, { zen: [row("working")], bridge: [{ id: "working" }] });
  await refreshCatalogCache();
  assert.equal(findModel("working").status, "verified");
  assert.equal(findModel("working").advertised, true);
  assert.equal(getRegistrySnapshot().lastError, null);
});

test("a failed bridge source prevents uncertain absence from retiring a working model", async () => {
  advertise({ working: free() });
  await refreshCatalogCache();
  recordModelSuccess("working");
  advertise({});
  replies.bridge = null;
  now += 100;
  await refreshCatalogCache();
  assert.equal(findModel("working").status, "verified");
  assert.equal(getRegistrySnapshot().stale, true);
});

test("explicit paid/deprecated metadata outranks old and newly recorded successes", async () => {
  advertise({ working: free(), "big-pickle": free({ status: "deprecated" }), "beam-free": free({ status: "deprecated" }) });
  await refreshCatalogCache();
  recordModelSuccess("working");
  advertise({ working: { cost: { input: "0.1", output: 0 } }, "big-pickle": free({ status: "deprecated" }), "beam-free": free({ status: "deprecated" }) });
  now += 100;
  await refreshCatalogCache();
  for (const id of ["working", "big-pickle", "beam-free"]) {
    recordModelSuccess(id);
    assert.equal(findModel(id), null, id);
    assert.equal(getRegistrySnapshot().models.find((m) => m.id === id).status, "retired");
  }
  assert.equal(modelsFromCache(loadCatalogCache()).some((m) => m.id === "working"), false);
});

test("Tidepool remains unavailable under the same advertisement; stronger evidence permits retry after cooldown", async () => {
  now += 86400000;
  advertise({ "tidepool-alpha-free": free() }, { zen: [], bridge: [] });
  await refreshCatalogCache();
  assert.equal(findModel("tidepool-alpha-free"), null);
  advertise({ "tidepool-alpha-free": free() });
  await refreshCatalogCache();
  assert.equal(findModel("tidepool-alpha-free").status, "unverified");
  assert.equal(findModel("tidepool-alpha-free").lastSuccessAt, null);
});

test("request failures persist classification without saving upstream body or credentials", async () => {
  advertise({ candidate: free() });
  await refreshCatalogCache();
  recordModelSuccess("candidate");
  now += 100;
  const secret = "Bearer private-do-not-store";
  assert.equal(recordModelFailure("candidate", { status: 400, body: JSON.stringify({ error: { message: `Model is unavailable. ${secret}` } }) }), true);
  assert.equal(findModel("candidate"), null);
  const cached = loadCatalogCache();
  assert.equal(cached.verification.candidate.lastFailureKind, "unavailable");
  assert.equal(cached.verification.candidate.lastFailureAt, now);
  assert.equal(fs.readFileSync(getCacheFilePath(), "utf8").includes(secret), false);
  assert.equal(recordModelFailure("missing", { status: 500 }), false);
  assert.equal(recordModelFailure("candidate", { status: 400, body: "Invalid max_tokens" }), false);
  assert.equal(recordModelFailure("candidate", { status: 401 }), false);
});

test("429 cooldown does not become a verified fallback without another success", async () => {
  advertise({ candidate: free() });
  await refreshCatalogCache();
  recordModelSuccess("candidate");
  now += 100;
  recordModelFailure("candidate", { status: 429 });
  assert.equal(findModel("candidate").status, "degraded");
  now += config.catalogRefreshMs + 1;
  assert.equal(findModel("candidate").status, "unverified");
  recordModelSuccess("candidate");
  assert.equal(findModel("candidate").status, "verified");
});

test("verification expiry and metadata freshness read current config values", async () => {
  advertise({ candidate: free() });
  await refreshCatalogCache();
  recordModelSuccess("candidate");
  now += 100;
  assert.equal(findModel("candidate").status, "verified");
  config.modelVerificationMaxAgeMs = 50;
  config.catalogMaxAgeMs = 50;
  assert.equal(findModel("candidate").status, "unverified");
  assert.equal(getRegistrySnapshot().stale, true);
  config.catalogRefreshMs = 12345;
  assert.equal(getRegistrySnapshot().refreshIntervalMs, 12345);
});

test("family collisions reject ambiguous aliases while exact IDs take priority", async () => {
  advertise({ a: free({ family: "shared" }), b: free({ family: "shared" }), shared: free({ family: "unique" }) });
  await refreshCatalogCache();
  assert.equal(findModel("shared").id, "shared");
  assert.equal(findModel("unique").id, "shared");
  advertise({ a: free({ family: "shared" }), b: free({ family: "shared" }) });
  await refreshCatalogCache();
  assert.equal(findModel("shared"), null);
  assert.equal(findModel("SHARED"), null);
  assert.equal(findModel("a").id, "a");
});

test("Zen protocols are retained; a Responses advertisement alone is not chat evidence", async () => {
  advertise({ "response-only": free(), "both-protocols": free() }, {
    zen: [row("response-only", { api: { responses: { base_url: "https://attacker.test" } } }), row("both-protocols", { supported_endpoints: ["chat/completions", "responses"] })], bridge: [],
  });
  await refreshCatalogCache();
  assert.equal(findModel("response-only"), null);
  const model = getRegistrySnapshot().models.find((m) => m.id === "response-only");
  assert.deepEqual(model.protocols, ["responses"]);
  assert.equal(model.status, "unverified");
  assert.equal(model.routable, false);
  assert.deepEqual(findModel("both-protocols").protocols, ["chat-completions", "responses"]);
  assert.equal(fs.readFileSync(getCacheFilePath(), "utf8").includes("attacker.test"), false);
});

test("Kilo preserves known unpriced rows, updates metadata, and admits only explicitly free additions", async () => {
  advertise({}, { kilo: [
    { id: "kilo-auto/free", name: "Renamed Kilo", context_length: 123000 },
    { id: "cohere/north-mini-code:free", pricing: { prompt: "0.01", completion: "0" } },
    { id: "new/free", pricing: { prompt: "0", completion: "0" }, context_length: 77777 },
    { id: "unknown/paid" },
    { id: "unknown/fake:free" },
  ] });
  await refreshCatalogCache();
  assert.equal(findModel("kilo-auto/free").name, "Renamed Kilo");
  assert.equal(findModel("kilo-auto/free").contextWindow, 123000);
  assert.equal(findModel("new/free").source, "kilo");
  assert.equal(findModel("new/free").status, "unverified");
  assert.equal(findModel("cohere/north-mini-code:free"), null);
  assert.equal(findModel("unknown/paid"), null);
  assert.equal(findModel("unknown/fake:free"), null);
  assert.equal(getAliveCatalog().filter((m) => m.source === "kilo").length, 8, "seven original fallbacks plus one discovered free model");
});

test("simultaneous refreshes share the identical in-flight promise and source requests", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  advertise({ candidate: free() });
  mockFetch(t, gate);
  const first = refreshCatalogCache();
  const second = refreshCatalogCache();
  const third = scheduleCatalogRefresh();
  assert.strictEqual(first, second);
  assert.strictEqual(first, third);
  assert.equal(calls.length, 4);
  assert.equal(getRegistrySnapshot().refreshing, true);
  release();
  await first;
  assert.equal(getRegistrySnapshot().refreshing, false);
  assert.ok(findModel("candidate"));
});

test("early refresh is debounced and manual refresh absorbs the pending request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  advertise({ candidate: free() });
  const first = scheduleCatalogRefresh();
  assert.strictEqual(scheduleCatalogRefresh(), first);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await first;
  assert.equal(calls.length, 4);
  const scheduled = scheduleCatalogRefresh();
  const manual = refreshCatalogCache();
  await Promise.all([scheduled, manual]);
  assert.equal(calls.length, 8);
  t.mock.timers.tick(1000);
  assert.equal(calls.length, 8);
});

test("startup refresh is asynchronous; periodic refresh and stop have a bounded lifecycle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  config.catalogRefreshMs = 5000;
  advertise({ candidate: free() });
  const startup = await initCatalog();
  assert.ok(startup.some((m) => m.id === "big-pickle"), "cached startup precedes discovery");
  await refreshCatalogCache();
  assert.equal(calls.length, 4);
  t.mock.timers.tick(4999);
  assert.equal(calls.length, 4);
  now += 5000;
  t.mock.timers.tick(1);
  await refreshCatalogCache();
  assert.equal(calls.length, 8);
  const pending = scheduleCatalogRefresh();
  stopCatalogRefresh();
  await pending;
  t.mock.timers.tick(50000);
  assert.equal(calls.length, 8);
  await refreshCatalogCache();
  assert.equal(calls.length, 12, "manual refresh remains usable after stopping background work");
});

test("a success in the same millisecond as a failure wins and survives persistence", async () => {
  advertise({ candidate: free() });
  await refreshCatalogCache();
  recordModelFailure("candidate", { status: 500 });
  assert.equal(findModel("candidate").status, "degraded");
  recordModelSuccess("candidate");
  assert.equal(findModel("candidate").status, "verified");
  assert.equal(modelsFromCache(loadCatalogCache()).find((m) => m.id === "candidate").status, "verified");
});

test("verification recorded while a source refresh is in flight is not lost", async (t) => {
  advertise({ candidate: free() });
  await refreshCatalogCache();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mockFetch(t, gate);
  now += 100;
  const refresh = refreshCatalogCache();
  recordModelSuccess("candidate");
  release();
  await refresh;
  assert.equal(loadCatalogCache().verification.candidate.lastSuccessAt, now);
  assert.equal(findModel("candidate").status, "verified");
});

test("fetch timeouts read config at each attempt", async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const values = [];
  t.mock.method(AbortSignal, "timeout", (ms) => { values.push(ms); return timeout(ms); });
  config.catalogTimeoutMs = 123;
  await refreshCatalogCache();
  assert.deepEqual(values, [123, 123, 123, 123]);
  config.catalogTimeoutMs = 456;
  await refreshCatalogCache();
  assert.deepEqual(values.slice(4), [456, 456, 456, 456]);
});

test("malformed successful source responses preserve last known models", async () => {
  advertise({ candidate: free() });
  await refreshCatalogCache();
  recordModelSuccess("candidate");
  replies = { metadata: { opencode: { models: { invalid: null } } }, zen: { data: [{}] }, bridge: { nonsense: [] }, kilo: { data: null } };
  await refreshCatalogCache();
  assert.equal(findModel("candidate").status, "verified");
  assert.equal(getRegistrySnapshot().stale, true);
});

test("legacy fetch exports retain Set return types and malformed lists fail cleanly", async () => {
  replies.zen = { data: [{ id: "any" }] };
  replies.kilo = { data: [] };
  assert.deepEqual([...await fetchOpenCodeCatalog()], ["any"]);
  assert.deepEqual([...await fetchKiloCatalog()], []);
  replies.zen = { data: [{ name: "missing ID" }] };
  assert.equal(await fetchOpenCodeCatalog(), null);
});

test("cache rejects corruption and atomically persists only normalized facts", () => {
  fs.writeFileSync(getCacheFilePath(), "{not-json");
  assert.deepEqual(loadCatalogCache(), { fetchedAt: 0 });
  assert.equal(saveCatalogCache({ version: 2, fetchedAt: 1, models: [{ id: "model", name: "Name", authorization: "secret", cost: { key: "secret" } }], sources: {}, verification: { model: { lastSuccessAt: 3, body: "secret" } }, token: "secret" }), true);
  const text = fs.readFileSync(getCacheFilePath(), "utf8");
  assert.equal(text.includes("secret"), false);
  assert.equal(loadCatalogCache().verification.model.lastSuccessAt, 3);
  assert.deepEqual(fs.readdirSync(dataDir), ["models-cache.json"]);
});
