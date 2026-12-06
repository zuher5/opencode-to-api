import { config } from "../config.js";
import { log } from "../utils/logger.js";
import { CATALOG_BOOTSTRAP, KILO_MODELS } from "./definitions.js";
import { getCacheFilePath, loadCatalogCache, saveCatalogCache } from "./cache.js";
import { opencodeHeaders } from "../adapters/opencode-zen.js";
import { kiloHeaders } from "../adapters/kilo.js";

const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const positive = (value) => (typeof value === "number" || (typeof value === "string" && value.trim())) && Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
const setting = (key, fallback) => positive(config[key]) ?? fallback;
const refreshMs = () => setting("catalogRefreshMs", 300_000);
const numeric = (value) => (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) && Number.isFinite(Number(value));
const zero = (value) => numeric(value) && Number(value) === 0;
const boolean = (value) => typeof value === "boolean" ? value : null;

export function isTrustedCatalogBaseUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && (!url.port || url.port === "443") && (url.hostname === "opencode.ai" || url.hostname.endsWith(".opencode.ai"));
  } catch { return false; }
}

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

function normalizeModel(id, model, source = "opencode") {
  const price = model.cost?.text ? { input: model.cost.text.input?.price, output: model.cost.text.output?.price }
    : model.cost ?? (model.pricing ? { input: model.pricing.prompt ?? model.pricing.input, output: model.pricing.completion ?? model.pricing.output } : null);
  const free = price && zero(price.input) && zero(price.output) ? true : null;
  const paid = price && ((numeric(price.input) && Number(price.input) !== 0) || (numeric(price.output) && Number(price.output) !== 0));
  const priceProvided = model.cost?.text
    ? own(model.cost.text, "input") || own(model.cost.text, "output")
    : ["input", "output"].some((key) => own(model.cost ?? {}, key)) || ["prompt", "completion", "input", "output"].some((key) => own(model.pricing ?? {}, key));
  const toolCall = boolean(model.tool_call ?? model.capabilities?.tools?.supported);
  const status = typeof model.status === "string" ? model.status.toLowerCase() : "";
  const excluded = ["deprecated", "retired", "removed", "disabled"].includes(status) || model.deprecated === true ? "deprecated"
    : paid || model.paid === true || status === "paid" ? "paid"
      : priceProvided && !free ? "unknown-pricing"
        : toolCall === false || (model.type && model.type !== "chat") ? "unsupported" : null;
  const input = model.modalities?.input ?? model.architecture?.input_modalities ?? model.input;
  return {
    id, name: typeof model.name === "string" ? model.name : id, source,
    family: typeof model.family === "string" && model.family.trim() ? model.family.trim().toLowerCase() : null,
    reasoning: boolean(model.reasoning ?? model.capabilities?.reasoning?.supported),
    contextWindow: positive(model.limit?.context ?? model.context_length ?? model.contextWindow),
    maxTokens: positive(model.limit?.output ?? model.top_provider?.max_completion_tokens ?? model.maxTokens),
    inputLimit: positive(model.limit?.input),
    input: Array.isArray(input) && input.every((v) => typeof v === "string") ? [...new Set(input.map((v) => v.startsWith("image/") ? "image" : v.startsWith("audio/") ? "audio" : v.startsWith("video/") ? "video" : v === "application/pdf" ? "pdf" : v))] : null,
    toolCall, protocols: protocolsFrom(model), free, excluded,
  };
}

export function parseCatalogData(json) {
  if (!object(json?.opencode) || !object(json.opencode.models)) return {};
  const entries = Object.entries(json.opencode.models);
  if (!entries.every(([id, model]) => id.trim() && object(model))) return {};
  const models = entries.map(([id, model]) => normalizeModel(id, model));
  const eligible = models.filter((m) => m.free && !m.excluded);
  const familyGroups = new Map();
  for (const model of eligible) if (model.family) familyGroups.set(model.family, [...(familyGroups.get(model.family) ?? []), model.id]);
  // Endpoint destinations come exclusively from config, never from a payload.
  return {
    freeModels: eligible.map((m) => m.id),
    modelFacts: Object.fromEntries(models.map((m) => [m.id.toLowerCase(), { ...m, maxOutput: m.maxTokens }])),
    modelFamilies: Object.fromEntries([...familyGroups].filter(([, ids]) => ids.length === 1).map(([family, ids]) => [family, ids[0]])),
    models,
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

export async function fetchOpenCodeCatalogApi() {
  const json = await fetchJson(config.opencodeCatalogApi);
  const parsed = parseCatalogData(json);
  return parsed.models ? parsed : null;
}

function extractCatalog(data, source = "opencode") {
  if (!object(data) || !Array.isArray(data.data) || !data.data.every((m) => object(m) && typeof m.id === "string" && m.id.trim())) return null;
  const models = data.data.map((m) => normalizeModel(m.id, m, source));
  // Retain the historical Set return type for existing integrations.
  const ids = new Set(models.map((m) => m.id));
  Object.defineProperty(ids, "models", { value: models });
  return ids;
}

export async function fetchOpenCodeCatalog() {
  return extractCatalog(await fetchJson(`${config.upstreamOpenCodeCatalog.replace(/\/+$/, "")}/models`, opencodeHeaders(true)));
}

export async function fetchOpenCodeBridgeCatalog() {
  const base = config.opencodeBridgeUrl ?? "http://127.0.0.1:20129/v1";
  if (!base) return null;
  return extractCatalog(await fetchJson(`${base.replace(/\/+$/, "")}/models`));
}

export async function fetchKiloCatalog() {
  return extractCatalog(await fetchJson(config.kiloModelsUrl, kiloHeaders()), "kilo");
}

function initialState() {
  const models = [
    ...CATALOG_BOOTSTRAP.models.map(({ evidence, ...m }) => ({ ...m, retirementReason: m.excluded, failureSourceCount: m.lastFailureAt ? 1 : 0 })),
    ...KILO_MODELS.map((m) => ({ ...m, free: true, toolCall: null, protocols: ["chat-completions"], advertised: false, lastSuccessAt: null, lastFailureAt: null, lastFailureKind: null })),
  ];
  return { version: 2, fetchedAt: CATALOG_BOOTSTRAP.fetchedAt, lastAttemptAt: 0, lastError: null, sources: {}, models, verification: Object.fromEntries(models.filter((m) => m.lastSuccessAt || m.lastFailureAt).map((m) => [m.id, {
    lastSuccessAt: m.lastSuccessAt, lastFailureAt: m.lastFailureAt, lastFailureKind: m.lastFailureKind, lastFailureStatus: m.lastFailureStatus ?? null, failureSourceCount: m.failureSourceCount ?? 0, verifiedProtocols: m.verifiedProtocols ?? [],
  }])) };
}

function legacyState(cache) {
  const base = initialState();
  const hasOpenCode = Array.isArray(cache.opencode);
  const hasKilo = Array.isArray(cache.kilo);
  const hasMetadata = Array.isArray(cache.catalogApi?.freeModels);
  if (!hasOpenCode && !hasKilo && !hasMetadata) return base;
  const ids = new Set([...(cache.opencode ?? []), ...(cache.catalogApi?.freeModels ?? [])]);
  const known = new Map(base.models.map((m) => [m.id, m]));
  const families = Object.entries(cache.catalogApi?.modelFamilies ?? {});
  base.models = [...ids].flatMap((id) => {
    const prior = known.get(id);
    if (prior?.excluded) return [prior];
    if (!prior && !cache.catalogApi?.freeModels?.includes(id)) return [];
    const facts = cache.catalogApi?.modelFacts?.[id.toLowerCase()] ?? {};
    return [{ ...(prior ?? normalizeModel(id, {})), ...facts, id, source: "opencode", free: true, advertised: true, family: families.find(([, target]) => target === id)?.[0] ?? prior?.family ?? null, maxTokens: facts.maxTokens ?? facts.maxOutput ?? prior?.maxTokens ?? null }];
  });
  base.models.push(...(hasKilo ? KILO_MODELS.filter((m) => cache.kilo.includes(m.id)) : KILO_MODELS).map((m) => ({ ...m, free: true, advertised: hasKilo, protocols: ["chat-completions"] })));
  base.fetchedAt = cache.fetchedAt ?? 0;
  return base;
}

function stateFromCache(cache) {
  if (cache?.version === 2 && Array.isArray(cache.models)) return { ...cache, sources: cache.sources ?? {}, verification: cache.verification ?? {} };
  return legacyState(cache ?? {});
}

let state;
let statePath;
let inFlight;
let interval;
let intervalMs;
let scheduled;
let scheduledResolve;
let scheduledPromise;

function ensureState() {
  const file = getCacheFilePath();
  if (!state || statePath !== file) {
    stopCatalogRefresh();
    statePath = file;
    state = stateFromCache(loadCatalogCache());
    inFlight = undefined;
  }
  return state;
}

function sourceCount(snapshot, id) {
  return ["metadata", "zen", "bridge"].filter((key) => snapshot.sources[key]?.models?.some((m) => m.id === id)).length;
}

function viewModel(model, snapshot, now = Date.now()) {
  const verification = snapshot.verification?.[model.id] ?? model;
  const lastSuccessAt = verification.lastSuccessAt ?? null;
  const lastFailureAt = verification.lastFailureAt ?? null;
  const lastFailureKind = verification.lastFailureKind ?? null;
  const failed = lastFailureAt && verification.lastOutcome !== "success" && (!lastSuccessAt || lastFailureAt >= lastSuccessAt);
  const recovering = failed && now - lastFailureAt >= refreshMs() && model.advertised && (lastFailureKind !== "unavailable" || sourceCount(snapshot, model.id) > (verification.failureSourceCount ?? 1));
  const verified = lastSuccessAt && now - lastSuccessAt <= setting("modelVerificationMaxAgeMs", 86_400_000) && !failed;
  const retired = model.retirementReason || model.excluded || model.free !== true;
  const status = retired ? "retired" : failed && !recovering ? (lastFailureKind === "unavailable" ? "unavailable" : "degraded") : verified ? "verified" : "unverified";
  const knownChat = verification.verifiedProtocols?.includes("chat-completions") || snapshot.sources.bridge?.models?.some(entry => entry.id === model.id);
  const protocols = model.protocols ?? null;
  const routable = Boolean(["verified", "unverified", "degraded"].includes(status) && model.toolCall !== false && (!protocols || protocols.includes("chat-completions") || knownChat));
  return {
    ...model, api: "openai-completions", status, advertised: Boolean(model.advertised),
    lastSuccessAt, lastFailureAt, lastFailureKind, lastFailureStatus: verification.lastFailureStatus ?? null,
    reasoning: model.reasoning ?? null, contextWindow: model.contextWindow ?? null,
    maxTokens: model.maxTokens ?? null, input: model.input ?? null, protocols, routable,
  };
}

export function modelsFromCache(cache) {
  const snapshot = stateFromCache(cache);
  return snapshot.models.map((m) => viewModel(m, snapshot)).filter((m) => m.routable);
}

function reconcile(snapshot) {
  const prior = new Map(snapshot.models.map((m) => [m.id, m]));
  const ids = new Set(prior.keys());
  for (const source of Object.values(snapshot.sources)) for (const model of source.models ?? []) ids.add(model.id);
  const models = [];
  const fields = ["name", "family", "reasoning", "contextWindow", "maxTokens", "inputLimit", "input", "toolCall", "protocols"];
  for (const id of ids) {
    const old = prior.get(id);
    const entries = ["metadata", "zen", "bridge", "kilo"].flatMap((key) => {
      const model = snapshot.sources[key]?.models?.find((m) => m.id === id);
      return model ? [{ key, model }] : [];
    });
    if (!entries.length) {
      if (!old) continue;
      const allAbsent = old.source === "kilo"
        ? snapshot.sources.kilo?.models?.length === 0
        : ["metadata", "zen", "bridge"].every((key) => {
          const source = snapshot.sources[key];
          return source?.models && !source.lastError && source.lastAttemptAt === snapshot.lastAttemptAt;
        });
      models.push({ ...old, ...(Object.keys(snapshot.sources).length ? { advertised: false } : {}), ...(allAbsent ? { retirementReason: old.retirementReason || "absent" } : {}) });
      continue;
    }
    const source = entries.some((entry) => entry.key !== "kilo") ? "opencode" : "kilo";
    const eligible = entries.some(({ model }) => model.free === true);
    const exclusion = entries.find(({ model }) => model.excluded)?.model.excluded ?? null;
    // An unpriced ID from /models is advertisement, not proof it is free.
    // Known Kilo rows survive catalogs that omit cost fields.
    if (!old && !eligible && !exclusion) continue;
    const next = { ...old, id, source, advertised: true, free: eligible || old?.free === true, excluded: exclusion };
    for (const field of fields) next[field] = entries.find(({ model }) => model[field] !== null && model[field] !== undefined)?.model[field] ?? null;
    // Bare bridge/Kilo lists cannot erase known limits and capabilities. Rich
    // metadata does replace old facts, including setting unknown values to null.
    if (entries.every(({ key, model }) => ["bridge", "kilo"].includes(key) && !model.free && !model.excluded)) {
      for (const field of fields) if (next[field] === null) next[field] = old?.[field] ?? null;
      if (old?.name && next.name === id) next.name = old.name;
    }
    const authoritative = entries.find(({ key }) => key === (source === "kilo" ? "kilo" : "metadata"));
    next.retirementReason = exclusion || (old?.retirementReason && old.retirementReason !== "absent" && !(authoritative?.model.free && !authoritative.model.excluded) ? old.retirementReason : null);
    models.push(next);
  }
  snapshot.models = models;
}

function persist(snapshot) {
  if (state === snapshot && statePath === getCacheFilePath()) saveCatalogCache(snapshot);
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
  const attemptAt = snapshot.lastAttemptAt;
  const operation = Promise.all([
    fetchOpenCodeCatalogApi(), fetchOpenCodeCatalog(), fetchOpenCodeBridgeCatalog(), fetchKiloCatalog(),
  ]).then((results) => {
    const keys = ["metadata", "zen", "bridge", "kilo"];
    const failed = [];
    let succeeded = false;
    results.forEach((result, index) => {
      const key = keys[index];
      const prior = snapshot.sources[key] ?? {};
      if (result !== null) {
        succeeded = true;
        snapshot.sources[key] = { fetchedAt: Date.now(), lastAttemptAt: attemptAt, lastError: null, models: result.models };
      } else {
        failed.push(key);
        snapshot.sources[key] = { ...prior, lastAttemptAt: attemptAt, lastError: "discovery_failed" };
      }
    });
    if (succeeded) snapshot.fetchedAt = Date.now();
    snapshot.lastError = failed.length ? `Discovery failed: ${failed.join(", ")}` : null;
    reconcile(snapshot);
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
  log("info", `Catalog loaded with ${models.length} routable models`);
  return Promise.resolve(models);
}

export function getRegistrySnapshot() {
  const snapshot = ensureState();
  const now = Date.now();
  const sourceFailures = Object.values(snapshot.sources).some((source) => source.lastError);
  return {
    models: snapshot.models.map((m) => structuredClone(viewModel(m, snapshot, now))),
    fetchedAt: snapshot.fetchedAt ?? 0, lastAttemptAt: snapshot.lastAttemptAt ?? 0,
    lastError: snapshot.lastError ?? null,
    stale: !snapshot.fetchedAt || now - snapshot.fetchedAt > setting("catalogMaxAgeMs", 900_000) || sourceFailures,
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
  const family = modelId.toLowerCase();
  const matches = catalog.filter((m) => m.family?.toLowerCase() === family);
  return matches.length === 1 ? matches[0] : null;
}

export function recordModelSuccess(id) {
  const snapshot = ensureState();
  const model = snapshot.models.find((m) => m.id === id);
  if (!model) return false;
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
  snapshot.verification = { ...snapshot.verification, [id]: { ...(snapshot.verification[id] ?? {}), lastFailureAt: Date.now(), lastOutcome: "failure", lastFailureStatus: Number.isInteger(status) ? status : null, lastFailureKind: failureKind, failureSourceCount: sourceCount(snapshot, id) } };
  persist(snapshot);
  scheduleCatalogRefresh();
  return true;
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
