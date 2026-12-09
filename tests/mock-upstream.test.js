import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer, stopServer } from "../src/server.js";
import { getLocalApiKey } from "../src/auth/local-auth.js";
import { config } from "../src/config.js";
import { setRelayEnabled, getRelayStats } from "../src/proxy/relay.js";
import { seedBridgeCatalog } from "./setup.js";

test("Mock Upstream - Chat completions end-to-end tests", async (t) => {
  // The catalog is bridge-only, so the fixture seeds the exact advertised set.
  seedBridgeCatalog(["big-pickle"]);

  const mockUpstream = http.createServer((req, res) => {
    if (req.url?.includes("/chat/completions")) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write('data: {"id":"msg_123","choices":[{"delta":{"role":"assistant","content":"Mocked "},"index":0}]}\n\n');
      res.write('data: {"id":"msg_123","choices":[{"delta":{"content":"Response"},"index":0}]}\n\n');
      res.write('data: {"id":"msg_123","choices":[{"delta":{},"finish_reason":"stop","index":0}],"usage":{"prompt_tokens":2,"completion_tokens":2,"total_tokens":4}}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));

  const originalBridge = config.opencodeBridgeUrl;
  config.opencodeBridgeUrl = `http://127.0.0.1:${mockUpstream.address().port}/inference/v1`;
  const relayWasEnabled = getRelayStats().enabled;
  setRelayEnabled(false);

  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const { server, host } = await startServer(port);
  const baseUrl = `http://${host}:${port}`;
  const apiKey = getLocalApiKey();

  t.after(async () => {
    await stopServer(server);
    await new Promise((resolve) => mockUpstream.close(resolve));
    config.opencodeBridgeUrl = originalBridge;
    setRelayEnabled(relayWasEnabled);
  });

  const nonStreamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "big-pickle", messages: [{ role: "user", content: "Test non-stream" }], stream: false }),
  });
  assert.equal(nonStreamRes.status, 200);
  const nonStreamData = await nonStreamRes.json();
  assert.equal(nonStreamData.object, "chat.completion");
  assert.equal(nonStreamData.choices[0].message.content, "Mocked Response");
  assert.equal(nonStreamData.choices[0].finish_reason, "stop");

  // Dashboard chat uses the same handler without a key on loopback.
  const dashboardRes = await fetch(`${baseUrl}/api/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "big-pickle", messages: [{ role: "user", content: "Dashboard" }], stream: false }),
  });
  assert.equal(dashboardRes.status, 200);
  assert.equal((await dashboardRes.json()).choices[0].message.content, "Mocked Response");

  const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "big-pickle", messages: [{ role: "user", content: "Test stream" }], stream: true }),
  });
  assert.equal(streamRes.status, 200);
  assert.ok(streamRes.headers.get("content-type")?.includes("text/event-stream"));
  const text = await streamRes.text();
  assert.ok(text.includes("Mocked "));
  assert.ok(text.includes("Response"));
  assert.ok(text.includes("[DONE]"));
});
