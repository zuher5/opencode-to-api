import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer, stopServer } from "../src/server.js";
import { getLocalApiKey } from "../src/auth/local-auth.js";
import { seedBridgeCatalog } from "./setup.js";
import { handleRequest } from "../src/router.js";

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("Server Endpoints - local dashboard without login and keyed /v1 API", async (t) => {
  seedBridgeCatalog(["fixture-model", "second-model"]);
  const { server, port, host } = await startServer(await freePort());
  const baseUrl = `http://${host}:${port}`;
  const apiKey = getLocalApiKey();

  t.after(async () => {
    await stopServer(server);
  });

  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthData = await healthRes.json();
  assert.equal(healthData.status, "ok");
  assert.equal(healthData.modelsCount, 2);

  // `/api/*` is the local dashboard: loopback requests need no key.
  const info = await fetch(`${baseUrl}/api/info`);
  assert.equal(info.status, 200);
  assert.equal((await info.json()).modelsCount, 2);
  const dashboardModels = await fetch(`${baseUrl}/api/models`);
  assert.equal(dashboardModels.status, 200);
  assert.deepEqual((await dashboardModels.json()).data.map((m) => m.id), ["fixture-model", "second-model"]);

  // `/v1/*` remains the keyed public contract for external clients.
  const unauthRes = await fetch(`${baseUrl}/v1/models`);
  assert.equal(unauthRes.status, 401);
  assert.equal((await unauthRes.json()).error?.type, "authentication_error");

  const modelsRes = await fetch(`${baseUrl}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(modelsRes.status, 200);
  const modelsData = await modelsRes.json();
  assert.equal(modelsData.object, "list");
  assert.deepEqual(modelsData.data.map((m) => m.id), ["fixture-model", "second-model"]);

  const singleModelRes = await fetch(`${baseUrl}/v1/models/fixture-model`, { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(singleModelRes.status, 200);
  assert.equal((await singleModelRes.json()).id, "fixture-model");

  const missingModelRes = await fetch(`${baseUrl}/v1/models/unknown-xyz`, { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(missingModelRes.status, 404);

  // The dashboard chat route uses the same validation without a credential.
  const dashboardChat = await fetch(`${baseUrl}/api/chat/completions`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(dashboardChat.status, 400);

  const emptyPostRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(emptyPostRes.status, 400);

  const optionsRes = await fetch(`${baseUrl}/v1/chat/completions`, { method: "OPTIONS" });
  assert.equal(optionsRes.status, 204);
  assert.equal(optionsRes.headers.get("access-control-allow-origin"), "*");

  // The public Responses API stays deliberately unsupported.
  const responses = await fetch(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "fixture-model", input: "hi" }),
  });
  assert.equal(responses.status, 501);
});

test("dashboard routes refuse requests that did not arrive over loopback", async () => {
  const response = { status: 0, headers: {}, body: "" };
  const res = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); },
    end(body) { this.body = body ?? ""; },
    writableEnded: false, destroyed: false, on() {},
  };
  const req = {
    method: "GET", url: "/api/info",
    headers: { host: "127.0.0.1:20129" },
    socket: { remoteAddress: "192.168.1.50", encrypted: false },
    once() {}, off() {},
  };
  await handleRequest(req, res);
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).error.code, "loopback_required");
});
