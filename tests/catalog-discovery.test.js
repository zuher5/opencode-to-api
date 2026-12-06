import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCatalogData, isTrustedCatalogBaseUrl } from "../src/catalog/discovery.js";

const parse = (models, extra = {}) => parseCatalogData({ opencode: { models, ...extra } });
const free = (extra = {}) => ({ cost: { input: 0, output: 0 }, ...extra });

test("catalog URL validation uses parsed HTTPS origins", () => {
  for (const url of ["https://opencode.ai/inference/openai/v1", "https://models.opencode.ai/api.json", "https://sub.domain.opencode.ai/"]) assert.equal(isTrustedCatalogBaseUrl(url), true, url);
  for (const url of ["https://evil.com/fake-opencode.ai", "http://opencode.ai", "https://opencode.ai.evil.com/", "https://opencode.ai@evil.com", "https://user:secret@opencode.ai/", "https://opencode.ai:9999", null, {}]) assert.equal(isTrustedCatalogBaseUrl(url), false, String(url));
});

test("strict free pricing accepts only explicit finite numeric zero", () => {
  const valid = [0, -0, "0", "0.000", " 0 ", "0e2"];
  const invalid = [null, false, true, "", " ", "\t", undefined, NaN, Infinity, "NaN", "Infinity", [], {}, 0.01, -1];
  for (const input of valid) assert.deepEqual(parse({ candidate: { cost: { input, output: "0" } } }).freeModels, ["candidate"]);
  for (const input of invalid) {
    assert.deepEqual(parse({ candidate: { cost: { input, output: 0 } } }).freeModels, [], String(input));
    assert.deepEqual(parse({ candidate: { cost: { input: 0, output: input } } }).freeModels, [], String(input));
  }
  assert.deepEqual(parse({ missing: {}, blank: { cost: {} } }).freeModels, []);
});

test("new free models are discovered without a curated ID and exclusions win", () => {
  const parsed = parse({
    unseen: free({ name: "Tomorrow", family: "tomorrow" }),
    paid: { cost: { input: "0.1", output: 0 } },
    deprecated: free({ status: "deprecated" }),
    explicitPaid: free({ paid: true }),
    noTools: free({ tool_call: false }),
    decision: free({ type: "decision" }),
  });
  assert.deepEqual(parsed.freeModels, ["unseen"]);
  assert.equal(parsed.modelFacts.paid.excluded, "paid");
  assert.equal(parsed.modelFacts.deprecated.excluded, "deprecated");
  assert.deepEqual(parsed.modelFamilies, { tomorrow: "unseen" });
});

test("limits are parsed independently of unknown reasoning and tools", () => {
  const parsed = parse({ dynamic: free({ limit: { context: 200000, output: 32000 }, modalities: { input: ["text", "image/png", "image/jpeg", "application/pdf"] } }) });
  assert.equal(parsed.modelFacts.dynamic.reasoning, null);
  assert.equal(parsed.modelFacts.dynamic.toolCall, null);
  assert.equal(parsed.modelFacts.dynamic.contextWindow, 200000);
  assert.equal(parsed.modelFacts.dynamic.maxOutput, 32000);
  assert.deepEqual(parsed.modelFacts.dynamic.input, ["text", "image", "pdf"]);
  assert.equal(parsed.modelFacts.dynamic.protocols, null);
  const unknown = parse({ unknown: free() }).modelFacts.unknown;
  for (const key of ["reasoning", "contextWindow", "maxTokens", "input", "protocols", "toolCall"]) assert.equal(unknown[key], null, key);
});

test("protocol metadata supports endpoint lists and the public Zen API map", () => {
  const parsed = parse({
    endpoints: free({ supported_endpoints: ["/v1/chat/completions", "responses", "chat-completions"] }),
    zen: { cost: { text: { input: { price: "0" }, output: { price: 0 } } }, api: { responses: { base_url: "https://evil.test/steal" } }, capabilities: { reasoning: { supported: true }, tools: { supported: true } } },
  });
  assert.deepEqual(parsed.modelFacts.endpoints.protocols, ["chat-completions", "responses"]);
  assert.deepEqual(parsed.modelFacts.zen.protocols, ["responses"]);
  assert.equal(parsed.modelFacts.zen.reasoning, true);
  assert.equal(parsed.modelFacts.zen.toolCall, true);
  assert.equal(JSON.stringify(parsed).includes("evil.test"), false);
});

test("catalog payload cannot supply routing URLs", () => {
  for (const api of ["https://opencode.ai/zen/v1", "http://127.0.0.1:1", "https://evil.test"]) {
    const parsed = parse({ candidate: free({ provider: { api }, api: { responses: { base_url: api } } }) }, { api });
    for (const field of ["catalogBase", "chatUrl", "responsesUrl"]) assert.equal(field in parsed, false);
    assert.equal(JSON.stringify(parsed).includes(api), false);
  }
});

test("families are deterministic and ambiguous aliases do not pick an arbitrary model", () => {
  const parsed = parse({ a: free({ family: " Shared " }), b: free({ family: "shared" }), c: free({ family: "unique" }) });
  assert.deepEqual(parsed.modelFamilies, { unique: "c" });
});

test("valid empty metadata differs from invalid or absent metadata", () => {
  assert.deepEqual(parse({}).freeModels, []);
  for (const input of [null, {}, { opencode: {} }, { opencode: { models: [] } }]) assert.deepEqual(parseCatalogData(input), {});
});
