import test from "node:test";
import assert from "node:assert/strict";
import { startServer, stopServer } from "../src/server.js";
import http from 'node:http';
import { getLocalApiKey } from "../src/auth/local-auth.js";

test("Web GUI & Relay API endpoints", async (t) => {
  const { server, port, host } = await startServer(18992);
  const baseUrl = `http://${host}:${port}`;
  const auth = { Authorization: `Bearer ${getLocalApiKey()}` };

  t.after(async () => {
    await stopServer(server);
  });

  // 1. GET / (Web GUI HTML)
  const guiRes = await fetch(`${baseUrl}/`);
  assert.equal(guiRes.status, 200);
  assert.ok(guiRes.headers.get("content-type")?.includes("text/html"));
  const html = await guiRes.text();
  assert.ok(html.includes("OpenCode-to-API Dashboard & Playground"));
  assert.ok(html.includes("tab-playground"));

  // 2. GET /api/info
  const denied = await fetch(`${baseUrl}/api/info`);
  assert.equal(denied.status, 401);
  const infoRes = await fetch(`${baseUrl}/api/info`, { headers: auth });
  assert.equal(infoRes.status, 200);
  const info = await infoRes.json();
  assert.equal(info.status, "ok");
  assert.equal(info.apiKey, undefined);
  assert.ok(info.catalog);
  assert.equal(infoRes.headers.get("cache-control"), "no-store");
  assert.equal(infoRes.headers.get("access-control-allow-origin"), null);
  for (const asset of ["/manifest.json", "/sw.js"]) assert.equal((await fetch(`${baseUrl}${asset}`)).status, 200);
  for (const endpoint of ["/api/relay", "/api/proxy", "/api/catalog"]) assert.equal((await fetch(`${baseUrl}${endpoint}`)).status, 401);
  const cross = await fetch(`${baseUrl}/api/relay`, { method: "POST", headers: { ...auth, "Content-Type": "application/json", Origin: "https://example.org" }, body: JSON.stringify({ action: "toggle", enabled: true }) });
  assert.equal(cross.status, 403);
  const badHost = await new Promise((resolve, reject) => {
    const request = http.get(`${baseUrl}/api/info`, { headers: { ...auth, Host: 'untrusted.example' } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    request.on('error', reject);
  });
  assert.equal(badHost, 403);
  assert.ok(typeof info.modelsCount === "number");

  // 3. GET /api/relay
  const relayRes = await fetch(`${baseUrl}/api/relay`, { headers: auth });
  assert.equal(relayRes.status, 200);
  const relayData = await relayRes.json();
  assert.equal(typeof relayData.enabled, "boolean");
  assert.ok(Array.isArray(relayData.relays));

  // 4. POST /api/relay (add relay)
  const addRes = await fetch(`${baseUrl}/api/relay`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "add",
      url: "https://custom-relay-worker.vercel.app",
      label: "Custom Worker Test",
    }),
  });
  assert.equal(addRes.status, 200);
  const addData = await addRes.json();
  const added = addData.relays.find((r) => r.url === "https://custom-relay-worker.vercel.app");
  assert.ok(added, "Relay should be in saved list");
  assert.equal(added.label, "Custom Worker Test");

  // 5. POST /api/relay (toggle relay)
  const toggleRes = await fetch(`${baseUrl}/api/relay`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "toggle", enabled: true }),
  });
  assert.equal(toggleRes.status, 200);
  const toggleData = await toggleRes.json();
  assert.equal(toggleData.enabled, true);

  // 6. POST /api/relay (remove relay)
  const removeRes = await fetch(`${baseUrl}/api/relay`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "remove",
      url: "https://custom-relay-worker.vercel.app",
    }),
  });
  assert.equal(removeRes.status, 200);
  const removeData = await removeRes.json();
  const stillExists = removeData.relays.find((r) => r.url === "https://custom-relay-worker.vercel.app");
  assert.equal(stillExists, undefined, "Relay should be removed");
});
