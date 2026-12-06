#!/usr/bin/env node
/**
 * Readiness and streamed chat self-check for opencode-to-api.
 * node src/verify.js          probes the current routable model list
 * node src/verify.js --quick  stops after one successful chat route
 */
import http from "node:http";
import { pathToFileURL } from "node:url";

let ACTIVE_PORT = parseInt(process.env.PORT || "18080", 10);
const RAW_HOST = process.env.HOST || "127.0.0.1";
const HOST = RAW_HOST === "0.0.0.0" || RAW_HOST === "::" ? "127.0.0.1" : RAW_HOST;
const API_KEY = process.env.LOCAL_API_KEY || process.env.BANSOS_API_KEY || process.env.OPENAI_API_KEY || "sk-2004";
const QUICK = process.argv.includes("--quick");

function getBaseUrl() {
  return `http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${ACTIVE_PORT}`;
}

export async function detectActivePort() {
  if (process.env.PORT) {
    ACTIVE_PORT = parseInt(process.env.PORT, 10);
    return ACTIVE_PORT;
  }
  for (let p = 18080; p <= 18100; p++) {
    try {
      const res = await fetch(`http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${p}/health`, {
        signal: AbortSignal.timeout(600),
      });
      if (res.ok) {
        const body = await res.json().catch(() => null);
        if (body?.provider === "opencode-to-api" && body.check === "liveness" && /^node\//.test(body.runtime || "")) {
          ACTIVE_PORT = p;
          return ACTIVE_PORT;
        }
      }
    } catch {}
  }
  return ACTIVE_PORT;
}

const C = {
  reset: "\x1b[0m", dim: "\x1b[2m", bold: "\x1b[1m", green: "\x1b[32m",
  yellow: "\x1b[33m", red: "\x1b[31m", cyan: "\x1b[36m",
};
const ok = (s) => `${C.green}${s}${C.reset}`;
const warn = (s) => `${C.yellow}${s}${C.reset}`;
const bad = (s) => `${C.red}${s}${C.reset}`;

export function assembleSse(raw) {
  let content = "";
  let reasoning = "";
  let finish = null;
  let usage = null;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const chunk = line.slice(5).trim();
    if (!chunk || chunk === "[DONE]") continue;
    let ev;
    try { ev = JSON.parse(chunk); } catch { continue; }
    if (ev?.error) return { error: ev.error };
    const choice = ev?.choices?.[0];
    if (choice?.delta?.content) content += choice.delta.content;
    reasoning += choice?.delta?.reasoning_content || choice?.delta?.reasoning || "";
    if (choice?.finish_reason) finish = choice.finish_reason;
    if (ev?.usage) usage = ev.usage;
  }
  return {
    choices: [{ message: { role: "assistant", content, reasoning_content: reasoning }, finish_reason: finish }],
    usage,
  };
}

function request(method, path, body = null, timeoutMs = QUICK ? 25000 : 120000) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = { Authorization: `Bearer ${API_KEY}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: HOST, port: ACTIVE_PORT, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("error", (err) => resolve({ status: 0, error: err.code || err.message }));
      res.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch {}
        if (!parsed && /^\s*data:/.test(data)) parsed = assembleSse(data);
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: data });
      });
    });
    req.on("error", (err) => resolve({ status: 0, error: err.code || err.message }));
    req.setTimeout(timeoutMs, () => {
      resolve({ status: 0, error: "timeout" });
      req.destroy();
    });
    if (payload) req.write(payload);
    req.end();
  });
}

// Keep discovery order for ties; prefer evidence of success, then big-pickle.
export function orderModels(models) {
  const verified = (m) => (m.status || m.availability) ? (m.status || m.availability) === "verified" : Boolean(m.last_success_at);
  const timestamp = (value) => typeof value === "number" && Number.isFinite(value) ? value : (Date.parse(value) || 0);
  const preferred = (m) => m.id.split("/").pop() === "big-pickle";
  const seen = new Set();
  return models.filter((m) => {
    if (!m || typeof m.id !== "string" || !m.id || seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  }).sort((a, b) => Number(verified(b)) - Number(verified(a)) ||
    Number(preferred(b)) - Number(preferred(a)) ||
    timestamp(b.last_success_at) - timestamp(a.last_success_at));
}

async function probe(model, send, quick) {
  const started = Date.now();
  const res = await send("POST", "/v1/chat/completions", {
    model,
    messages: [{ role: "user", content: quick ? "Say OK" : "Write a Python function `add(a,b)` that returns their sum. Output code only." }],
    max_tokens: quick ? 100 : 1024,
    stream: true,
  }, quick ? 25000 : 120000);
  const ms = Date.now() - started;
  const error = res.body?.error;
  const code = String(error?.code || error?.type || "");
  const detail = String(error?.message || res.error || `HTTP ${res.status}`).slice(0, 120);
  if (res.status === 429 || /rate.?limit|quota_exhausted/.test(code)) return { state: "ratelimited", ms, detail };
  if (res.status === 403 || /egress|ip.?flagged|ip.?blocked|gate.?closed/.test(code)) return { state: "egress-rejected", ms, detail };
  if (res.status !== 200 || error) return { state: "failed", ms, detail };

  const message = res.body?.choices?.[0]?.message;
  const content = typeof message?.content === "string" ? message.content.trim() : "";
  const reasoning = (message?.reasoning_content || "").trim();
  if (!content && reasoning) return { state: "thinking-only", ms, detail: `${reasoning.length} chars of reasoning, no answer` };
  if (!content) return { state: "empty", ms, detail: "No answer content" };
  return { state: "ok", ms, chars: content.length, outTokens: res.body?.usage?.completion_tokens };
}

// Injectable I/O keeps regression checks local and avoids real model requests.
export async function runVerify({ quick = QUICK, send = request, detectPort = detectActivePort, log = console.log } = {}) {
  await detectPort();
  const base = getBaseUrl();
  log(`\n${C.bold}opencode-to-api — readiness self-check${C.reset}`);
  log(`${C.dim}${base}${C.reset}\n`);

  const readiness = await send("GET", "/health/ready", null, 10000);
  if (readiness.status !== 200 || readiness.body?.status !== "ready" || readiness.body?.dependencies?.opencode?.ready !== true) {
    const detail = readiness.error || readiness.body?.status || `HTTP ${readiness.status}`;
    log(`  ${bad("FAIL")} bridge is not ready: ${detail}`);
    log("  Check the local bridge and OpenCode dependency before retrying. No chat probes were sent.\n");
    return 1;
  }
  log(`  ${ok("OK")} bridge ready; OpenCode dependency ready`);

  const listed = await send("GET", "/v1/models", null, 15000);
  if (listed.status !== 200 || !Array.isArray(listed.body?.data)) {
    const detail = listed.status === 401 ? "API key rejected; set LOCAL_API_KEY" : listed.error || `HTTP ${listed.status}`;
    log(`  ${bad("FAIL")} cannot list routable models: ${detail}\n`);
    return 1;
  }
  const models = orderModels(listed.body.data);
  if (!models.length) {
    log(`  ${warn("WARN")} no routable models listed at /v1/models\n`);
    return 1;
  }
  log(`  Probing up to ${models.length} streamed chat routes${quick ? " (quick: stop after one success)" : ""}...\n`);

  const results = [];
  let stopped = false;
  for (const { id: model } of models) {
    const result = await probe(model, send, quick);
    results.push({ model, ...result });
    const time = `${(result.ms / 1000).toFixed(1)}s`.padStart(6);
    if (result.state === "ok") {
      log(`  ${ok("OK")}   ${model.padEnd(38)} ${time}  ${C.dim}${result.chars} chars, ${result.outTokens ?? "?"} tokens${C.reset}`);
      if (quick) break;
    } else {
      log(`  ${result.state === "ratelimited" || result.state === "egress-rejected" ? warn("BLOCKED") : bad("FAIL")} ${model.padEnd(38)} ${time}  ${result.detail}`);
      if (result.state === "ratelimited" || result.state === "egress-rejected") {
        stopped = true;
        log("  Stopping further probes after upstream rate limiting or egress rejection.");
        break;
      }
    }
  }

  const passed = results.filter((r) => r.state === "ok");
  const failures = results.filter((r) => r.state !== "ok");
  const blocked = failures.filter((r) => r.state === "ratelimited" || r.state === "egress-rejected");
  const untested = models.length - results.length;
  log(`\n${C.bold}Summary${C.reset}`);
  log(`  ${passed.length} passed, ${failures.length - blocked.length} failed, ${blocked.length} blocked, ${untested} untested (${results.length}/${models.length} routes tested).`);
  if (failures.length) {
    log(`  ${warn("Partial failures:")} ${failures.map((r) => `${r.model} (${r.state}: ${r.detail})`).join("; ")}`);
  }
  if (passed.length) {
    if (quick) log(`\n  ${ok("Quick success: one chat route passed.")} This does not verify all models.`);
    else if (failures.length || untested) log(`\n  ${warn("Partial success:")} ${passed.length} chat route(s) passed; the full catalog was not verified.`);
    else log(`\n  ${ok("All listed chat routes passed.")}`);
    log(`  OpenAI client base URL: ${C.cyan}${base}/v1${C.reset}\n`);
    return 0;
  }
  if (stopped) {
    log(`\n  ${warn("No chat route passed before upstream rejection.")} Retry after resolving the limit or egress issue.\n`);
    return 2;
  }
  log(`\n  ${bad("No chat route answered.")} Check bridge logs for details.\n`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerify().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(`Verification failed: ${err.message}`);
    process.exitCode = 1;
  });
}
