import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer, stopServer } from "../src/server.js";
import { getLocalApiKey } from "../src/auth/local-auth.js";
import { seedBridgeCatalog } from "./setup.js";

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("Web GUI & Relay API endpoints work without a login on loopback", async (t) => {
  seedBridgeCatalog(["fixture-model"]);
  const { server, port, host } = await startServer(await freePort());
  const baseUrl = `http://${host}:${port}`;
  const key = getLocalApiKey();

  t.after(async () => {
    await stopServer(server);
  });

  const guiRes = await fetch(`${baseUrl}/`);
  assert.equal(guiRes.status, 200);
  assert.ok(guiRes.headers.get("content-type")?.includes("text/html"));
  const html = await guiRes.text();
  assert.ok(html.includes("OpenCode-to-API Dashboard & Playground"));
  assert.ok(html.includes("tab-playground"));
  for (const removed of ["login-panel", "api-key-input", "sessionStorage", "Sign in required", "Connect to your local API"]) {
    assert.equal(html.includes(removed), false, `dashboard must not contain ${removed}`);
  }
  assert.equal(html.includes(key), false, "the configured key is never embedded in the page");
  assert.ok(html.includes("/api/chat/completions"), "chat uses the local dashboard route");

  const infoRes = await fetch(`${baseUrl}/api/info`);
  assert.equal(infoRes.status, 200);
  const info = await infoRes.json();
  assert.equal(info.status, "ok");
  assert.equal(info.apiKey, undefined);
  assert.ok(info.catalog);
  assert.equal(infoRes.headers.get("cache-control"), "no-store");
  assert.equal(infoRes.headers.get("access-control-allow-origin"), null);

  for (const endpoint of ["/api/relay", "/api/proxy", "/api/catalog", "/api/models"]) {
    assert.equal((await fetch(`${baseUrl}${endpoint}`)).status, 200, endpoint);
  }
  for (const asset of ["/manifest.json", "/sw.js"]) assert.equal((await fetch(`${baseUrl}${asset}`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/v1/models`)).status, 401, "/v1 keeps its API key");

  const cross = await fetch(`${baseUrl}/api/relay`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://example.org" }, body: JSON.stringify({ action: "toggle", enabled: true }) });
  assert.equal(cross.status, 403);
  const badHost = await new Promise((resolve, reject) => {
    const request = http.get(`${baseUrl}/api/info`, { headers: { Host: "untrusted.example" } }, response => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
    request.on("error", reject);
  });
  assert.equal(badHost, 403);

  const addRes = await fetch(`${baseUrl}/api/relay`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "add", url: "https://custom-relay-worker.vercel.app", label: "Custom Worker Test" }),
  });
  assert.equal(addRes.status, 200);
  const added = (await addRes.json()).relays.find((r) => r.url === "https://custom-relay-worker.vercel.app");
  assert.ok(added, "Relay should be in saved list");
  assert.equal(added.label, "Custom Worker Test");

  const toggleRes = await fetch(`${baseUrl}/api/relay`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "toggle", enabled: true }),
  });
  assert.equal(toggleRes.status, 200);
  assert.equal((await toggleRes.json()).enabled, true);

  const removeRes = await fetch(`${baseUrl}/api/relay`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "remove", url: "https://custom-relay-worker.vercel.app" }),
  });
  assert.equal(removeRes.status, 200);
  assert.equal((await removeRes.json()).relays.find((r) => r.url === "https://custom-relay-worker.vercel.app"), undefined);
});
