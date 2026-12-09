import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { fetchOpenCodeBridgeCatalog, normalizeBridgeModel } from "../src/catalog/discovery.js";

const previous = { ...config };
afterEach(() => Object.assign(config, previous));

test("bridge rows normalize to exact IDs and unknown capabilities stay null", () => {
  const model = normalizeBridgeModel({ id: "  big-pickle  ", object: "model", created: 1, owned_by: "opencode" });
  assert.equal(model.id, "big-pickle");
  assert.equal(model.name, "big-pickle");
  assert.equal(model.source, "opencode");
  assert.equal(model.free, true);
  for (const field of ["reasoning", "contextWindow", "maxTokens", "input", "inputLimit", "toolCall", "family", "protocols"]) assert.equal(model[field], null, field);
  for (const invalid of [null, {}, { id: "" }, { id: "   " }, { id: 42 }, "big-pickle", []]) assert.equal(normalizeBridgeModel(invalid), null, JSON.stringify(invalid));
});

test("bridge metadata is preserved only when the bridge actually sends it", () => {
  const model = normalizeBridgeModel({
    id: "rich", name: "Rich Model", family: " Shared ", reasoning: true, tool_call: true,
    limit: { context: 200000, output: 32000, input: 100000 },
    modalities: { input: ["text", "image/png", "application/pdf"] },
    supported_endpoints: ["/v1/chat/completions", "responses"],
  });
  assert.equal(model.name, "Rich Model");
  assert.equal(model.family, "shared");
  assert.equal(model.reasoning, true);
  assert.equal(model.toolCall, true);
  assert.equal(model.contextWindow, 200000);
  assert.equal(model.maxTokens, 32000);
  assert.equal(model.inputLimit, 100000);
  assert.deepEqual(model.input, ["text", "image", "pdf"]);
  assert.deepEqual(model.protocols, ["chat-completions", "responses"]);
});

test("explicit paid, deprecated and unsupported bridge rows are excluded", () => {
  assert.equal(normalizeBridgeModel({ id: "paid", pricing: { prompt: "0.01", completion: 0 } }).excluded, "paid");
  assert.equal(normalizeBridgeModel({ id: "cost", cost: { input: 0.02, output: 0 } }).excluded, "paid");
  assert.equal(normalizeBridgeModel({ id: "old", status: "deprecated" }).excluded, "deprecated");
  assert.equal(normalizeBridgeModel({ id: "retired", deprecated: true }).excluded, "deprecated");
  assert.equal(normalizeBridgeModel({ id: "embedded", tool_call: false }).excluded, "unsupported");
  assert.equal(normalizeBridgeModel({ id: "decision", type: "decision" }).excluded, "unsupported");
  const free = normalizeBridgeModel({ id: "free", cost: { input: 0, output: 0 } });
  assert.equal(free.excluded, null);
  assert.equal(free.free, true);
});

test("bridge discovery reads only <bridge>/models and validates the payload", async (t) => {
  const seen = [];
  config.opencodeBridgeUrl = "http://127.0.0.1:20130/v1/";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    seen.push({ url, signal: options.signal });
    return new Response(JSON.stringify({ object: "list", data: [{ id: "one" }, { id: "two" }] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const result = await fetchOpenCodeBridgeCatalog();
  assert.equal(seen[0].url, "http://127.0.0.1:20130/v1/models");
  assert.ok(seen[0].signal instanceof AbortSignal);
  assert.deepEqual(result.models.map((m) => m.id), ["one", "two"]);
});

test("unreachable, malformed or non-list bridge responses yield no catalog", async (t) => {
  config.opencodeBridgeUrl = "http://127.0.0.1:20130/v1";
  const invalid = [[503, "{}"], [200, "not-json"], [200, JSON.stringify({ data: [{ name: "missing id" }] })], [200, JSON.stringify({ data: "nope" })]];
  for (const [status, payload] of invalid) {
    t.mock.method(globalThis, "fetch", async () => new Response(payload, { status, headers: { "content-type": "application/json" } }));
    assert.equal(await fetchOpenCodeBridgeCatalog(), null, `${status} ${payload}`);
  }
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  assert.deepEqual((await fetchOpenCodeBridgeCatalog()).models, [], "an explicit empty list is a valid empty catalog");
});

test("a network failure never surfaces raw error details", async (t) => {
  config.opencodeBridgeUrl = "http://127.0.0.1:20130/v1";
  t.mock.method(globalThis, "fetch", async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:20130 secret-token"); });
  assert.equal(await fetchOpenCodeBridgeCatalog(), null);
});
