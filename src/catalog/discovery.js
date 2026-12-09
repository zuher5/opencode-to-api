import { config } from "../config.js";
import { log } from "../utils/logger.js";
import { loadCatalogCache, saveCatalogCache } from "./cache.js";

// The Bun bridge is the only source of truth for model membership. Metadata
// catalogs, static definitions and third-party free lists are never merged in:
// a model exists here only if `GET <bridge>/v1/models` returned it.
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const positive = (value) => (typeof value === "number" || (typeof value === "string" && value.trim())) && Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
const setting = (key, fallback) => positive(config[key]) ?? fallback;
const refreshMs = () => setting("catalogRefreshMs", 300_000);
const numeric = (value) => (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) && Number.isFinite(Number(value));
const boolean = (value) => typeof value === "boolean" ? value : null;

function protocolsFrom(model) {
  let entries = model.supported_endpoints;
  if (object(entries)) entries = Object.keys(entries);
  if (!Array.isArray(entries) && object(model.api)) entries = Object.keys(model.api);
  if (!Array.isArray(entries) && Array.isArray(model.protocols)) entries = model.protocols;
  if (!Array.isArray(entries)) return null;
  return [...new Set(entries.filter((v) => typeof v === "string").map((v) => {
    const name = v.toLowerCase().replace(/^\/+|\/+$/g, "").replace(/^v1\//, "");
    if (["chat/completions", "chat-completions", "openai-chat", "openai-completions"].includes(name)) return "chat-completions";
    if (["responses", "openai-responses"].includes(name)) return "responses";
    if (["messages", "anthropic-messages"].includes(name)) return "messages";
    return name;
  }))];
}

// Bridge rows are usually bare `{id, object, owned_by}`. Nothing is invented:
// unknown capability fields stay null, and the model is free because the bridge
// only serves its free tier. Explicit paid/deprecated rows are still refused.
export function normalizeBridgeModel(entry) {
  if (!object(entry) || typeof entry.id !== "string" || !entry.id.trim()) return null;
  const id = entry.id.trim();
  const price = entry.cost?.text
    ? { input: entry.cost.text.input?.price, output: entry.cost.text.output?.price }
    : entry.cost ?? (entry.pricing ? { input: entry.pricing.prompt ?? entry.pricing.input, output: entry.pricing.completion ?? entry.pricing.output } : null);
  const paid = price && ((numeric(price.input) && Number(price.input) !== 0) || (numeric(price.output) && Number(price.output) !== 0));
  const status = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
  const toolCall = boolean(entry.tool_call ?? entry.capabilities?.tools?.supported);
  const excluded = ["deprecated", "retired", "removed", "disabled"].includes(status) || entry.deprecated === true ? "deprecated"
    : paid || entry.paid === true || status === "paid" ? "paid"
      : toolCall === false || (entry.type && entry.type !== "chat") ? "unsupported" : null;
  const input = entry.modalities?.input ?? entry.architecture?.input_modalities ?? entry.input;
  return {
    id, name: typeof entry.name === "string" && entry.name.trim() ? entry.name : id, source: "opencode",
    family: typeof entry.family === "string" && entry.family.trim() ? entry.family.trim().toLowerCase() : null,
    reasoning: boolean(entry.reasoning ?? entry.capabilities?.reasoning?.supported),
    contextWindow: positive(entry.limit?.context ?? entry.context_length ?? entry.contextWindow ?? entry.context_window),
    maxTokens: positive(entry.limit?.output ?? entry.top_provider?.max_completion_tokens ?? entry.maxTokens ?? entry.max_tokens),
    inputLimit: positive(entry.limit?.input),
    input: Array.isArray(input) && input.every((v) => typeof v === "string") ? [...new Set(input.map((v) => v.startsWith("image/") ? "image" : v.startsWith("audio/") ? "audio" : v.startsWith("video/") ? "video" : v === "application/pdf" ? "pdf" : v))] : null,
    toolCall, protocols: protocolsFrom(entry), free: !paid, excluded,
  };
}

async function fetchJson(url, headers) {
  try {
    const res = await fetch(url, { ...(headers ? { headers } : {}), signal: AbortSignal.timeout(setting("catalogTimeoutMs", 10_000)) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    log("debug", "Model catalog source unavailable");
    return null;
  }
}

export async function fetchOpenCodeBridgeCatalog() {
  const base = config.opencodeBridgeUrl;
  if (!base) return null;
  const data = await fetchJson(`${base.replace(/\/+$/, "")}/models`);
  if (!object(data) || !Array.isArray(data.data) || !data.data.every((m) => object(m) && typeof m.id === "string" && m.id.trim())) return null;
  const models = data.data.map(normalizeBridgeModel).filter(Boolean);
  return { models };
}

function initialState() {
  return { version: 3, fetchedAt: 0, lastAttemptAt: 0, lastError: null, models: [], verification: {} };
}

function stateFromCache(cache) {
  if (cache?.version === 3 && Array.isArray(cache.models)) return { ...cache, verification: cache.verification ?? {} };
  return initialState();
}

let state;
let statePath;
let inFlight;
let interval;
let intervalMs;
let scheduled;
let scheduledResolve;
let scheduledPromise;
// Process-local proof that the current supervisor observed a successful bridge
// catalog fetch. A cache alone must never satisfy readiness after a restart.
let liveAt = 0;

function ensureState() {
  const file = `${config.dataDir}\u0000models`;
  if (!state || statePath !== file) {
    stopCatalogRefresh();
    statePath = file;
    state = stateFromCache(loadCatalogCache());
    inFlight = undefined;
    liveAt = 0;
  }
  return state;
}

function viewModel(model, snapshot, now = Date.now()) {
  const verification = snapshot.verification?.[model.id] ?? {};
  const lastSuccessAt = verification.lastSuccessAt ?? null;
  const lastFailureAt = verification.lastFailureAt ?? null;
  const lastFailureKind = verification.lastFailureKind ?? null;
  const failed = lastFailureAt && verification.lastOutcome !== "success" && (!lastSuccessAt || lastFailureAt >= lastSuccessAt);
  const recovering = failed && now - lastFailureAt >= refreshMs();
  const verified = lastSuccessAt && now - lastSuccessAt <= setting("modelVerificationMaxAgeMs", 86_400_000) && !failed;
  const retired = model.excluded || model.free !== true;
  const status = retired ? "retired" : failed && !recovering ? (lastFailureKind === "unavailable" ? "unavailable" : "degraded") : verified ? "verified" : "unverified";
  const protocols = model.protocols ?? null;
  const routable = Boolean(!retired && ["verified", "unverified", "degraded"].includes(status) && model.toolCall !== false && (!protocols || protocols.includes("chat-completions")));
  return {
    ...model, name: typeof model.name === "string" && model.name.trim() ? model.name : model.id,
    api: "openai-completions", status, advertised: Boolean(model.advertised),
    lastSuccessAt, lastFailureAt, lastFailureKind, lastFailureStatus: verification.lastFailureStatus ?? null,
    reasoning: model.reasoning ?? null, contextWindow: model.contextWindow ?? null,
    maxTokens: model.maxTokens ?? null, inputLimit: model.inputLimit ?? null, input: model.input ?? null,
    family: model.family ?? null, toolCall: model.toolCall ?? null, protocols, routable,
  };
}

function persist(snapshot) {
  if (state === snapshot && statePath === `${config.dataDir}\u0000models`) saveCatalogCache(snapshot);
}

function startInterval() {
  const ms = refreshMs();
  if (interval && intervalMs === ms) return;
  if (interval) clearInterval(interval);
  intervalMs = ms;
  interval = setInterval(() => { refreshCatalogCache().catch(() => {}); }, ms);
  interval.unref?.();
}

// Deliberately not async: all overlapping callers receive the same Promise.
export function refreshCatalogCache() {
  const snapshot = ensureState();
  if (inFlight) return inFlight;
  if (scheduled) {
    clearTimeout(scheduled);
    scheduled = undefined;
  }
  const resolveScheduled = scheduledResolve;
  scheduledResolve = undefined;
  scheduledPromise = undefined;
  snapshot.lastAttemptAt = Date.now();
  const operation = fetchOpenCodeBridgeCatalog().then((result) => {
    if (result) {
      // A successful fetch replaces the whole set, including an empty one.
      snapshot.fetchedAt = Date.now();
      snapshot.lastError = null;
      snapshot.models = result.models.map((model) => ({ ...model, advertised: true, free: model.free === true }));
      liveAt = snapshot.fetchedAt;
    } else {
      // No bridge evidence means no routable models. Stale IDs are not offered.
      snapshot.lastError = "Bridge catalog unavailable";
      snapshot.models = [];
      liveAt = 0;
    }
    persist(snapshot);
    return snapshot;
  }).finally(() => {
    if (inFlight === operation) inFlight = undefined;
    if (interval && state === snapshot) startInterval();
  });
  inFlight = operation;
  if (resolveScheduled) operation.then(resolveScheduled);
  return operation;
}

export function initCatalog() {
  ensureState();
  startInterval();
  refreshCatalogCache().catch(() => {});
  const models = getAliveCatalog();
  log("info", `Bridge catalog loaded with ${models.length} routable models`);
  return Promise.resolve(models);
}

export function getRegistrySnapshot() {
  const snapshot = ensureState();
  const now = Date.now();
  const live = liveAt > 0 && !snapshot.lastError;
  return {
    models: snapshot.models.map((m) => structuredClone(viewModel(m, snapshot, now))),
    fetchedAt: snapshot.fetchedAt ?? 0, lastAttemptAt: snapshot.lastAttemptAt ?? 0,
    lastError: snapshot.lastError ?? null, live,
    stale: !live || !snapshot.fetchedAt || now - snapshot.fetchedAt > setting("catalogMaxAgeMs", 900_000),
    refreshing: Boolean(inFlight), refreshIntervalMs: refreshMs(),
  };
}

export function getAliveCatalog() {
  return getRegistrySnapshot().models.filter((m) => m.routable);
}

export function findModel(modelId) {
  if (typeof modelId !== "string" || !modelId) return null;
  const catalog = getAliveCatalog();
  const direct = catalog.find((m) => m.id === modelId);
  if (direct) return direct;
  const matches = catalog.filter((m) => m.family?.toLowerCase() === modelId.toLowerCase());
  return matches.length === 1 ? matches[0] : null;
}

export function recordModelSuccess(id) {
  const snapshot = ensureState();
  if (!snapshot.models.some((m) => m.id === id)) return false;
  const previous = snapshot.verification[id] ?? {};
  snapshot.verification = { ...snapshot.verification, [id]: { ...previous, lastSuccessAt: Date.now(), lastOutcome: "success", verifiedProtocols: [...new Set([...(previous.verifiedProtocols ?? []), "chat-completions"])] } };
  persist(snapshot);
  return true;
}

export function recordModelFailure(id, { status, body, kind } = {}) {
  const snapshot = ensureState();
  if (!snapshot.models.some((m) => m.id === id)) return false;
  const text = typeof body === "string" ? body : body?.error?.message ?? "";
  let failureKind = ["unavailable", "rate_limit", "auth", "timeout", "upstream", "network", "request"].includes(kind) ? kind : null;
  if (!failureKind) failureKind = status === 404 || (status === 400 && /model.{0,60}(unavailable|not found|not available|does not exist)/i.test(text)) ? "unavailable"
    : status === 429 ? "rate_limit" : status === 401 || status === 403 ? "auth" : status >= 500 ? "upstream" : status >= 400 ? "request" : "network";
  // Invalid caller input and account auth are not model availability evidence.
  if (["request", "auth"].includes(failureKind)) return false;
  // A temporary inference failure never removes the ID from the bridge list;
  // it only changes its routing status until the next success or refresh.
  snapshot.verification = { ...snapshot.verification, [id]: { ...(snapshot.verification[id] ?? {}), lastFailureAt: Date.now(), lastOutcome: "failure", lastFailureStatus: Number.isInteger(status) ? status : null, lastFailureKind: failureKind } };
  persist(snapshot);
  scheduleCatalogRefresh();
  return true;
}

export function modelsFromCache(cache) {
  const snapshot = stateFromCache(cache);
  return snapshot.models.map((m) => viewModel(m, snapshot)).filter((m) => m.routable);
}

export function scheduleCatalogRefresh() {
  ensureState();
  if (inFlight) return inFlight;
  if (scheduledPromise) return scheduledPromise;
  scheduledPromise = new Promise((resolve) => { scheduledResolve = resolve; });
  scheduled = setTimeout(() => {
    scheduled = undefined;
    refreshCatalogCache().catch(() => {});
  }, Math.min(1_000, refreshMs()));
  scheduled.unref?.();
  return scheduledPromise;
}

export function stopCatalogRefresh() {
  if (interval) clearInterval(interval);
  if (scheduled) clearTimeout(scheduled);
  interval = undefined;
  scheduled = undefined;
  scheduledResolve?.(state);
  scheduledResolve = undefined;
  scheduledPromise = undefined;
}
