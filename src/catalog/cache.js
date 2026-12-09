import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { log } from "../utils/logger.js";

// The live catalog is authoritative. This file only keeps the last bridge
// snapshot plus observed inference outcomes so a restart can show diagnostics
// and a short outage cannot invent models that the bridge never advertised.
export const CACHE_VERSION = 3;
const MODEL_FIELDS = ["id", "name", "source", "family", "reasoning", "contextWindow", "maxTokens", "inputLimit", "toolCall", "free", "excluded", "advertised", "thinkingFormat"];
const VERIFICATION_FIELDS = ["lastSuccessAt", "lastFailureAt", "lastFailureKind", "lastFailureStatus", "lastOutcome", "verifiedProtocols"];

export function getCacheFilePath() {
  return path.join(config.dataDir, "models-cache.json");
}

const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const timestamp = (value) => Number.isFinite(value) && value >= 0 ? value : 0;
const strings = (value) => Array.isArray(value) && value.every((v) => typeof v === "string");

function modelRecord(raw) {
  if (!object(raw) || typeof raw.id !== "string" || !raw.id.trim()) return null;
  const out = {};
  for (const key of MODEL_FIELDS) {
    const value = raw[key];
    if (value === null || ["string", "boolean"].includes(typeof value) || (typeof value === "number" && Number.isFinite(value))) out[key] = value;
  }
  for (const key of ["input", "protocols"]) {
    if (raw[key] === null || strings(raw[key])) out[key] = raw[key];
  }
  return out;
}

function verificationRecord(raw) {
  if (!object(raw)) return null;
  const out = {};
  for (const key of VERIFICATION_FIELDS) {
    const value = raw[key];
    if (value === null || ["string", "boolean"].includes(typeof value) || (typeof value === "number" && Number.isFinite(value))) out[key] = value;
  }
  if (strings(raw.verifiedProtocols)) out.verifiedProtocols = raw.verifiedProtocols;
  return Object.keys(out).length ? out : null;
}

function cleanSnapshot(raw) {
  const out = {
    version: CACHE_VERSION,
    fetchedAt: timestamp(raw.fetchedAt),
    lastAttemptAt: timestamp(raw.lastAttemptAt),
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    models: [],
    verification: {},
  };
  if (Array.isArray(raw.models)) out.models = raw.models.map(modelRecord).filter(Boolean);
  if (object(raw.verification)) {
    for (const [id, record] of Object.entries(raw.verification)) {
      const clean = verificationRecord(record);
      if (id && clean) out.verification[id] = clean;
    }
  }
  return out;
}

// Version 2 caches mixed metadata, Zen, bridge and Kilo rows. Only the bridge
// rows are evidence for this gateway, so everything else is discarded instead
// of being resurrected as a routable model.
function migrate(raw) {
  if (raw.version === CACHE_VERSION) return cleanSnapshot(raw);
  const bridge = raw.version === 2 ? raw.sources?.bridge : null;
  if (!object(bridge)) return cleanSnapshot({ fetchedAt: raw.fetchedAt });
  return cleanSnapshot({
    fetchedAt: bridge.fetchedAt ?? raw.fetchedAt,
    lastAttemptAt: raw.lastAttemptAt,
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    models: Array.isArray(bridge.models) ? bridge.models.map((m) => ({ ...m, source: "opencode", free: true, advertised: true })) : [],
    verification: raw.verification,
  });
}

function cleanCache(raw) {
  if (!object(raw)) return { version: CACHE_VERSION, fetchedAt: 0, lastAttemptAt: 0, lastError: null, models: [], verification: {} };
  return migrate(raw);
}

export function loadCatalogCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(getCacheFilePath(), "utf8"));
    const clean = cleanCache(raw);
    // Persist the migration once so removed multi-source rows cannot come back.
    if (!object(raw) || raw.version !== CACHE_VERSION) saveCatalogCache(clean);
    return clean;
  } catch (err) {
    if (err.code !== "ENOENT") log("debug", "Could not read model cache file", { error: err.message });
    return cleanCache(null);
  }
}

export function saveCatalogCache(data) {
  const filePath = getCacheFilePath();
  let tmpFile;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    tmpFile = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(cleanCache(data), null, 2), { mode: 0o600 });
    fs.renameSync(tmpFile, filePath);
    return true;
  } catch (err) {
    log("warn", "Model catalog cache save failed", { error: err.message });
    return false;
  } finally {
    if (tmpFile) try { fs.unlinkSync(tmpFile); } catch { /* Renamed or never created. */ }
  }
}
