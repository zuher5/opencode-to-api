import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { getAliveCatalog, getRegistrySnapshot, findModel, modelsFromCache, stopCatalogRefresh } from "../src/catalog/discovery.js";
import { loadCatalogCache } from "../src/catalog/cache.js";
import { CATALOG_BOOTSTRAP, OPENCODE_MODELS, KILO_MODELS } from "../src/catalog/definitions.js";

let dataDir;
const previous = { ...config };
const cacheFile = () => path.join(dataDir, "models-cache.json");
const write = (value) => fs.writeFileSync(cacheFile(), JSON.stringify(value), { mode: 0o600 });

beforeEach((t) => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-models-"));
  config.dataDir = dataDir;
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network access"); });
});
afterEach(() => {
  stopCatalogRefresh();
  Object.assign(config, previous);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("offline startup has no static models even though historical definitions still exist", () => {
  assert.deepEqual(getAliveCatalog(), []);
  assert.equal(findModel("big-pickle"), null);
  assert.equal(findModel("kilo-auto/free"), null);
  assert.equal(findModel("tidepool-alpha-free"), null);
  assert.deepEqual(getRegistrySnapshot().models, []);
  // The audit snapshot and Kilo definitions remain in the repository only for
  // the legacy adapter/tests; they are not a catalog source.
  assert.ok(CATALOG_BOOTSTRAP.models.length > 0);
  assert.equal(OPENCODE_MODELS.length, 11);
  assert.equal(KILO_MODELS.length, 8);
  for (const model of [...OPENCODE_MODELS, ...KILO_MODELS]) assert.equal(findModel(model.id), null, model.id);
});

test("only bridge rows survive a migrated multi-source cache", () => {
  write({
    version: 2, fetchedAt: 1_800_000_000_000, lastAttemptAt: 1_800_000_000_000, lastError: null,
    sources: {
      metadata: { models: [{ id: "tidepool-alpha-free" }] },
      zen: { models: [{ id: "zen-only" }] },
      bridge: { fetchedAt: 1_800_000_000_000, models: [{ id: "big-pickle" }, { id: "hy4-flash-free" }] },
      kilo: { models: [{ id: "kilo-auto/free" }] },
    },
    verification: { "big-pickle": { lastSuccessAt: 1_799_999_999_000, lastOutcome: "success" } },
  });
  const ids = getAliveCatalog().map((m) => m.id);
  assert.deepEqual(ids, ["big-pickle", "hy4-flash-free"]);
  for (const id of ["tidepool-alpha-free", "zen-only", "kilo-auto/free"]) assert.equal(findModel(id), null, id);
  assert.equal(findModel("big-pickle").status, "verified", "historical success for a bridge ID is retained");
  assert.equal(findModel("hy4-flash-free").status, "unverified");
});

test("bridge rows with missing capabilities stay unknown and never guess metadata", () => {
  write({
    version: 3, fetchedAt: 1_800_000_000_000, lastAttemptAt: 1_800_000_000_000, lastError: null,
    models: [{ id: "plain-model", source: "opencode", free: true, advertised: true }], verification: {},
  });
  const model = findModel("plain-model");
  assert.equal(model.name, "plain-model", "display fallback is the ID, not an invented title");
  for (const field of ["reasoning", "contextWindow", "maxTokens", "input", "inputLimit", "toolCall", "family", "protocols"]) assert.equal(model[field], null, field);
  assert.equal(model.status, "unverified");
});

test("explicitly paid or deprecated bridge rows cannot route", () => {
  write({
    version: 3, fetchedAt: 1_800_000_000_000, lastAttemptAt: 1_800_000_000_000, lastError: null,
    models: [
      { id: "free", source: "opencode", free: true, advertised: true },
      { id: "paid", source: "opencode", free: false, advertised: true },
      { id: "deprecated", source: "opencode", free: true, advertised: true, excluded: "deprecated" },
    ], verification: { paid: { lastSuccessAt: 1_800_000_000_000, lastOutcome: "success" } },
  });
  assert.deepEqual(getAliveCatalog().map((m) => m.id), ["free"]);
  const snapshot = getRegistrySnapshot();
  for (const id of ["paid", "deprecated"]) {
    assert.equal(snapshot.models.find((m) => m.id === id).status, "retired", id);
    assert.equal(findModel(id), null, id);
  }
});

test("empty or legacy caches never fall back to static definitions", () => {
  assert.deepEqual(modelsFromCache(loadCatalogCache()), []);
  assert.deepEqual(modelsFromCache({ version: 3, fetchedAt: 1, models: [], verification: {} }), []);
  assert.deepEqual(modelsFromCache({ fetchedAt: 0 }), []);
  assert.deepEqual(modelsFromCache({ fetchedAt: 1, opencode: ["big-pickle"], kilo: ["kilo-auto/free"] }), []);
});

test("registry snapshots are defensive copies", () => {
  write({
    version: 3, fetchedAt: 1_800_000_000_000, lastAttemptAt: 1_800_000_000_000, lastError: null,
    models: [{ id: "copy-model", name: "Copy", input: ["text"], source: "opencode", free: true, advertised: true }], verification: {},
  });
  const first = getRegistrySnapshot();
  first.models[0].name = "changed";
  first.models[0].input.push("changed");
  const second = getRegistrySnapshot();
  assert.equal(second.models[0].name, "Copy");
  assert.equal(second.models[0].input.includes("changed"), false);
});
