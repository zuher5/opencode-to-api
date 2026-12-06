import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { getAliveCatalog, getRegistrySnapshot, findModel, modelsFromCache, stopCatalogRefresh } from "../src/catalog/discovery.js";
import { CATALOG_BOOTSTRAP, OPENCODE_MODELS, KILO_MODELS, ALL_KNOWN_MODELS, KILO_MODEL_IDS, OPENCODE_MODEL_IDS, OPENCODE_RESPONSES_MODELS } from "../src/catalog/definitions.js";

let dataDir;
const previous = { ...config };
beforeEach((t) => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-models-"));
  config.dataDir = dataDir;
  t.mock.method(Date, "now", () => CATALOG_BOOTSTRAP.fetchedAt + 1000);
  t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network access"); });
});
afterEach(() => {
  stopCatalogRefresh();
  Object.assign(config, previous);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("offline snapshot exposes the 11 audited OpenCode models and eight Kilo fallbacks", () => {
  const catalog = getAliveCatalog();
  assert.equal(catalog.length, 19);
  assert.equal(OPENCODE_MODELS.length, 11);
  assert.equal(KILO_MODELS.length, 8);
  assert.equal(findModel("hy4-flash-free")?.status, "verified");
  assert.equal(findModel("kilo-auto/free")?.status, "unverified", "historical Kilo definitions do not invent recent verification");
  assert.equal(findModel("deepseek-v4.1-flash-free").contextWindow, 200000);
  assert.equal(findModel("deepseek-v4.1-flash-free").maxTokens, 32000);
  assert.equal(findModel("non-existent"), null);
  assert.equal(new Set(ALL_KNOWN_MODELS.map((m) => m.id)).size, ALL_KNOWN_MODELS.length);
  assert.equal(OPENCODE_MODEL_IDS.size, 11);
  assert.equal(KILO_MODEL_IDS.size, 8);
  assert.equal(OPENCODE_RESPONSES_MODELS.size, 0);
});

test("bootstrap keeps timestamp and inference provenance without marking Tidepool verified", () => {
  assert.equal(CATALOG_BOOTSTRAP.provenance.kind, "offline-audit");
  assert.equal(CATALOG_BOOTSTRAP.models.filter((m) => m.lastSuccessAt).length, 11);
  for (const model of CATALOG_BOOTSTRAP.models.filter((m) => m.lastSuccessAt)) {
    assert.equal(model.lastSuccessAt, Date.parse(CATALOG_BOOTSTRAP.provenance.checkedAt));
    assert.ok(model.evidence.inference.startsWith("results/"));
    assert.equal(model.evidence.timestampSource, "summary.json#checkedAt");
  }
  const snapshot = getRegistrySnapshot();
  const tidepool = snapshot.models.find((m) => m.id === "tidepool-alpha-free");
  assert.equal(tidepool.lastSuccessAt, null);
  assert.equal(tidepool.lastFailureKind, "unavailable");
  assert.equal(tidepool.status, "unavailable");
  assert.equal(tidepool.routable, false);
  assert.equal(findModel(tidepool.id), null);
});

test("retired metadata rows remain visible but cannot route", () => {
  for (const id of ["beam-free", "crouton-alpha-free", "inkling-2-small-free", "glm-5.3-flash-free"]) {
    const model = getRegistrySnapshot().models.find((m) => m.id === id);
    assert.equal(model.status, "retired");
    assert.equal(model.routable, false);
    assert.equal(findModel(id), null);
    assert.equal(OPENCODE_MODEL_IDS.has(id), false);
  }
});

test("a valid empty legacy cache never falls back to static definitions", () => {
  assert.deepEqual(modelsFromCache({ fetchedAt: 1, opencode: [], kilo: [] }), []);
  assert.deepEqual(modelsFromCache({ version: 2, fetchedAt: 1, models: [], sources: {}, verification: {} }), []);
  assert.equal(modelsFromCache({ fetchedAt: 0 }).length, 19);
});

test("legacy cache can introduce free metadata IDs but cannot inject unpriced unknown IDs", () => {
  const models = modelsFromCache({
    fetchedAt: 1, opencode: ["unknown-paid", "new-free"], kilo: ["arbitrary/free"],
    catalogApi: { freeModels: ["new-free"], modelFacts: { "new-free": { reasoning: null, contextWindow: 12345, maxOutput: 2345 } }, modelFamilies: { tomorrow: "new-free" } },
  });
  assert.deepEqual(models.map((m) => m.id), ["new-free"]);
  assert.equal(models[0].status, "unverified");
  assert.equal(models[0].contextWindow, 12345);
  assert.equal(models[0].maxTokens, 2345);
});

test("registry snapshots are defensive copies and unknown capabilities remain null", () => {
  const first = getRegistrySnapshot();
  first.models[0].name = "changed";
  first.models[0].input.push("changed");
  const second = getRegistrySnapshot();
  assert.notEqual(second.models[0].name, "changed");
  assert.equal(second.models[0].input.includes("changed"), false);
});
