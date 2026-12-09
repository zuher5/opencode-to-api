import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { getCacheFilePath, loadCatalogCache, saveCatalogCache } from "../src/catalog/cache.js";
import { initCatalog, getAliveCatalog, getRegistrySnapshot, findModel, modelsFromCache, refreshCatalogCache, recordModelSuccess, recordModelFailure, scheduleCatalogRefresh, stopCatalogRefresh } from "../src/catalog/discovery.js";

const original = { ...config };
let dataDir;
let now;
let reply;
let calls;
const BRIDGE = "http://127.0.0.1:29999/v1";
const bridgeUrl = `${BRIDGE}/models`;
const free = (extra = {}) => ({ cost: { input: 0, output: 0 }, ...extra });

function advertise(data) { reply = data; }
function mockFetch(t, gate) {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, bridgeUrl, `only the bridge catalog may be fetched: ${url}`);
    assert.ok(options.signal instanceof AbortSignal);
    calls.push(url);
    if (gate) await gate;
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply), { status: reply === null ? 503 : 200, headers: { "content-type": "application/json" } });
  });
}
beforeEach((t) => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-bridge-"));
  Object.assign(config, { dataDir, catalogRefreshMs: 300000, catalogTimeoutMs: 10000, catalogMaxAgeMs: 900000, modelVerificationMaxAgeMs: 86400000, opencodeBridgeUrl: BRIDGE });
  now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  calls = [];
  advertise({ data: [] });
  mockFetch(t);
});
afterEach(() => {
  stopCatalogRefresh();
  for (const key of Object.keys(config)) if (!(key in original)) delete config[key];
  Object.assign(config, original);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("a bridge refresh exposes exactly the advertised set with unknown capabilities left null", async () => {
  advertise({ data: [{ id: "not-in-any-definition" }, { id: "another-model" }] });
  await refreshCatalogCache();
  const models = getAliveCatalog();
  assert.deepEqual(models.map((m) => m.id), ["not-in-any-definition", "another-model"]);
  const model = findModel("not-in-any-definition");
  assert.equal(model.status, "unverified");
  assert.equal(model.lastSuccessAt, null);
  for (const field of ["reasoning", "contextWindow", "maxTokens", "input", "protocols"]) assert.equal(model[field], null, field);
  assert.equal(model.name, "not-in-any-definition", "missing names are not invented");
  assert.equal(calls.length, 1, "discovery touches only the bridge");
});

test("bridge metadata is used when present and never fetched from another catalog", async () => {
  advertise({ data: [{ id: "deepseek-v4.1-flash-free", limit: { context: 123456, output: 8765 }, reasoning: true }] });
  await refreshCatalogCache();
  const model = findModel("deepseek-v4.1-flash-free");
  assert.equal(model.contextWindow, 123456);
  assert.equal(model.maxTokens, 8765);
  assert.equal(model.reasoning, true);
  assert.equal(model.input, null, "absent input modalities stay unknown");
  assert.equal(model.toolCall, null);
  assert.equal(calls.length, 1);
});

test("success verifies a bridge model and persists across a cache-only startup", async (t) => {
  advertise({ data: [{ id: "newcomer" }] });
  await refreshCatalogCache();
  const fetchedAt = getRegistrySnapshot().fetchedAt;
  now += 100;
  assert.equal(recordModelSuccess("newcomer"), true);
  assert.equal(recordModelSuccess("unknown"), false);
  assert.equal(findModel("newcomer").status, "verified");
  const cached = loadCatalogCache();
  assert.equal(cached.verification.newcomer.lastSuccessAt, now);
  assert.equal(cached.fetchedAt, fetchedAt, "request success does not refresh the bridge snapshot");
  assert.equal(modelsFromCache(cached).find((m) => m.id === "newcomer").status, "verified");
  assert.equal(fs.statSync(getCacheFilePath()).mode & 0o777, 0o600);

  const second = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-restart-"));
  t.after(() => fs.rmSync(second, { recursive: true, force: true }));
  fs.copyFileSync(getCacheFilePath(), path.join(second, "models-cache.json"));
  config.dataDir = second;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mockFetch(t, gate);
  const startup = await initCatalog();
  assert.equal(startup.find((m) => m.id === "newcomer").status, "verified", "cached bridge rows are visible immediately");
  assert.equal(getRegistrySnapshot().live, false, "a cache alone never satisfies readiness");
  assert.equal(getRegistrySnapshot().refreshing, true);
  release();
  await refreshCatalogCache();
  assert.equal(getRegistrySnapshot().live, true);
});

test("a failed bridge refresh clears the active set instead of serving stale IDs", async () => {
  advertise({ data: [{ id: "working" }] });
  await refreshCatalogCache();
  recordModelSuccess("working");
  const cachedFetchedAt = getRegistrySnapshot().fetchedAt;
  now += 20000;
  reply = null;
  await refreshCatalogCache();
  assert.deepEqual(getAliveCatalog(), []);
  assert.equal(findModel("working"), null);
  const snapshot = getRegistrySnapshot();
  assert.equal(snapshot.fetchedAt, cachedFetchedAt);
  assert.equal(snapshot.lastAttemptAt, now);
  assert.equal(snapshot.stale, true);
  assert.equal(snapshot.live, false);
  assert.match(snapshot.lastError, /bridge/i);
  assert.equal(loadCatalogCache().verification.working.lastSuccessAt, now - 20000, "history is kept for diagnosis only");
});

test("a valid empty bridge catalog stays empty and never resurrects static models", async () => {
  await refreshCatalogCache();
  assert.deepEqual(getAliveCatalog(), []);
  assert.equal(findModel("big-pickle"), null);
  assert.deepEqual(getRegistrySnapshot().models, []);
  assert.equal(getRegistrySnapshot().lastError, null);
  assert.equal(getRegistrySnapshot().live, true);
  assert.equal(getRegistrySnapshot().stale, false);
});

test("a model removed from the bridge disappears immediately, even after a success", async () => {
  advertise({ data: [{ id: "working" }, { id: "removed" }] });
  await refreshCatalogCache();
  recordModelSuccess("removed");
  now += 100;
  advertise({ data: [{ id: "working" }] });
  await refreshCatalogCache();
  assert.equal(findModel("removed"), null);
  assert.equal(getAliveCatalog().some((m) => m.id === "removed"), false);
  assert.ok(findModel("working"));
});

test("explicit paid or deprecated bridge rows are not routable", async () => {
  advertise({ data: [{ id: "ok" }, { id: "paid", pricing: { prompt: "0.01", completion: 0 } }, { id: "gone", status: "deprecated" }] });
  await refreshCatalogCache();
  assert.ok(findModel("ok"));
  for (const id of ["paid", "gone"]) {
    assert.equal(findModel(id), null, id);
    assert.equal(getRegistrySnapshot().models.find((m) => m.id === id).status, "retired", id);
  }
  recordModelSuccess("paid");
  assert.equal(findModel("paid"), null, "a recorded success cannot revive an excluded row");
});

test("429 degrades routing without changing bridge membership, then recovers", async () => {
  advertise({ data: [{ id: "candidate" }] });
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

test("a 404 marks a model unavailable until the cooldown, without dropping the bridge row", async () => {
  advertise({ data: [{ id: "vanished" }] });
  await refreshCatalogCache();
  recordModelFailure("vanished", { status: 404, body: JSON.stringify({ error: { message: "Model is unavailable" } }) });
  assert.equal(findModel("vanished"), null);
  assert.equal(getRegistrySnapshot().models.find((m) => m.id === "vanished").status, "unavailable");
  now += config.catalogRefreshMs + 1;
  assert.equal(findModel("vanished").status, "unverified", "membership returns after the cooldown");
});

test("verification expiry and catalog freshness read current config values", async () => {
  advertise({ data: [{ id: "candidate" }] });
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

test("families remain optional aliases while exact IDs always win", async () => {
  advertise({ data: [{ id: "a", family: "shared" }, { id: "b", family: "shared" }, { id: "shared", family: "unique" }] });
  await refreshCatalogCache();
  assert.equal(findModel("shared").id, "shared");
  assert.equal(findModel("unique").id, "shared");
  advertise({ data: [{ id: "a", family: "shared" }, { id: "b", family: "shared" }] });
  await refreshCatalogCache();
  assert.equal(findModel("shared"), null);
  assert.equal(findModel("a").id, "a");
});

test("a Responses-only bridge row is listed but not routable over Chat Completions", async () => {
  advertise({ data: [{ id: "response-only", supported_endpoints: ["responses"] }] });
  await refreshCatalogCache();
  const model = getRegistrySnapshot().models.find((m) => m.id === "response-only");
  assert.deepEqual(model.protocols, ["responses"]);
  assert.equal(model.routable, false);
  assert.equal(findModel("response-only"), null);
});

test("simultaneous refreshes share one in-flight bridge request", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  advertise({ data: [{ id: "candidate" }] });
  mockFetch(t, gate);
  const first = refreshCatalogCache();
  const second = refreshCatalogCache();
  const third = scheduleCatalogRefresh();
  assert.strictEqual(first, second);
  assert.strictEqual(first, third);
  assert.equal(calls.length, 1);
  assert.equal(getRegistrySnapshot().refreshing, true);
  release();
  await first;
  assert.equal(getRegistrySnapshot().refreshing, false);
  assert.ok(findModel("candidate"));
});

test("refreshes are debounced and a manual refresh absorbs the pending one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  advertise({ data: [{ id: "candidate" }] });
  const first = scheduleCatalogRefresh();
  assert.strictEqual(scheduleCatalogRefresh(), first);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await first;
  assert.equal(calls.length, 1);
  const scheduled = scheduleCatalogRefresh();
  const manual = refreshCatalogCache();
  await Promise.all([scheduled, manual]);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1000);
  assert.equal(calls.length, 2);
});

test("startup primes a cached snapshot and periodic refresh stops cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  config.catalogRefreshMs = 5000;
  advertise({ data: [{ id: "candidate" }] });
  const first = await initCatalog();
  assert.deepEqual(first, [], "no static catalog exists before the bridge answers");
  await refreshCatalogCache();
  assert.equal(calls.length, 1);
  assert.ok(findModel("candidate"));
  t.mock.timers.tick(4999);
  assert.equal(calls.length, 1);
  now += 5000;
  t.mock.timers.tick(1);
  await refreshCatalogCache();
  assert.equal(calls.length, 2);
  const pending = scheduleCatalogRefresh();
  stopCatalogRefresh();
  await pending;
  t.mock.timers.tick(50000);
  assert.equal(calls.length, 2);
  await refreshCatalogCache();
  assert.equal(calls.length, 3, "manual refresh remains usable after background work stops");
});

test("a success in the same millisecond as a failure wins and survives persistence", async () => {
  advertise({ data: [{ id: "candidate" }] });
  await refreshCatalogCache();
  recordModelFailure("candidate", { status: 500 });
  assert.equal(findModel("candidate").status, "degraded");
  recordModelSuccess("candidate");
  assert.equal(findModel("candidate").status, "verified");
  assert.equal(modelsFromCache(loadCatalogCache()).find((m) => m.id === "candidate").status, "verified");
});

test("verification recorded while a bridge refresh is in flight is not lost", async (t) => {
  advertise({ data: [{ id: "candidate" }] });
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

test("catalog timeouts read config at each attempt", async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const values = [];
  t.mock.method(AbortSignal, "timeout", (ms) => { values.push(ms); return timeout(ms); });
  config.catalogTimeoutMs = 123;
  await refreshCatalogCache();
  assert.deepEqual(values, [123]);
  config.catalogTimeoutMs = 456;
  await refreshCatalogCache();
  assert.deepEqual(values.slice(1), [456]);
});

test("malformed bridge responses clear the active set and report stale", async () => {
  advertise({ data: [{ id: "candidate" }] });
  await refreshCatalogCache();
  recordModelSuccess("candidate");
  reply = { nonsense: [] };
  await refreshCatalogCache();
  assert.deepEqual(getAliveCatalog(), []);
  assert.equal(getRegistrySnapshot().stale, true);
  assert.match(getRegistrySnapshot().lastError, /bridge/i);
});

test("legacy multi-source caches migrate to bridge rows only", () => {
  const legacy = {
    version: 2,
    fetchedAt: 111,
    lastAttemptAt: 222,
    lastError: null,
    sources: {
      metadata: { models: [{ id: "tidepool-alpha-free" }] },
      zen: { models: [{ id: "zen-model" }] },
      bridge: { fetchedAt: 111, models: [{ id: "big-pickle" }, { id: "mimo-v2.6-flash-free" }] },
      kilo: { models: [{ id: "kilo-auto/free" }] },
    },
    verification: { "big-pickle": { lastSuccessAt: 5 } },
  };
  fs.writeFileSync(getCacheFilePath(), JSON.stringify(legacy));
  const migrated = loadCatalogCache();
  assert.equal(migrated.version, 3);
  assert.deepEqual(migrated.models.map((m) => m.id), ["big-pickle", "mimo-v2.6-flash-free"]);
  assert.equal(migrated.verification["big-pickle"].lastSuccessAt, 5);
  assert.deepEqual(modelsFromCache(migrated).map((m) => m.id), ["big-pickle", "mimo-v2.6-flash-free"]);
  const text = fs.readFileSync(getCacheFilePath(), "utf8");
  assert.doesNotMatch(text, /tidepool|zen-model|kilo-auto/);
});

test("cache rejects corruption and persists only normalized facts", () => {
  fs.writeFileSync(getCacheFilePath(), "{not-json");
  assert.equal(loadCatalogCache().version, 3);
  assert.deepEqual(loadCatalogCache().models, []);
  assert.equal(saveCatalogCache({ version: 3, fetchedAt: 1, models: [{ id: "model", name: "Name", authorization: "secret", cost: { key: "secret" } }], verification: { model: { lastSuccessAt: 3, body: "secret" } }, token: "secret" }), true);
  const text = fs.readFileSync(getCacheFilePath(), "utf8");
  assert.equal(text.includes("secret"), false);
  assert.equal(loadCatalogCache().verification.model.lastSuccessAt, 3);
  assert.deepEqual(fs.readdirSync(dataDir), ["models-cache.json"]);
});
