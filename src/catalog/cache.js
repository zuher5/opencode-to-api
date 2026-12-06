import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { log } from "../utils/logger.js";

export function getCacheFilePath() {
  return path.join(config.dataDir, "models-cache.json");
}

const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const timestamp = (value) => Number.isFinite(value) && value >= 0 ? value : 0;
const strings = (value) => Array.isArray(value) && value.every((v) => typeof v === "string");
const fields = ["id", "name", "source", "family", "reasoning", "contextWindow", "maxTokens", "inputLimit", "toolCall", "free", "excluded", "advertised", "lastSuccessAt", "lastFailureAt", "lastFailureKind", "lastFailureStatus", "lastOutcome", "failureSourceCount", "retirementReason", "thinkingFormat"];

// Persist normalized facts only. In particular, upstream bodies, credentials,
// headers, endpoint URLs, and arbitrary provider metadata never enter the cache.
function modelRecord(raw) {
  if (!object(raw) || typeof raw.id !== "string" || !raw.id.trim()) return null;
  const out = {};
  for (const key of fields) {
    const value = raw[key];
    if (value === null || ["string", "boolean"].includes(typeof value) || (typeof value === "number" && Number.isFinite(value))) out[key] = value;
  }
  for (const key of ["input", "protocols", "verifiedProtocols"]) {
    if (raw[key] === null || strings(raw[key])) out[key] = raw[key];
  }
  return out;
}

function cleanCache(raw) {
  if (!object(raw)) return { fetchedAt: 0 };
  const out = { fetchedAt: timestamp(raw.fetchedAt) };
  for (const key of ["opencode", "kilo"]) if (strings(raw[key])) out[key] = raw[key];
  // Old caches contain parser output, never copy their advertised base URLs.
  if (object(raw.catalogApi)) {
    out.catalogApi = {};
    if (strings(raw.catalogApi.freeModels)) out.catalogApi.freeModels = raw.catalogApi.freeModels;
    if (object(raw.catalogApi.modelFacts)) {
      out.catalogApi.modelFacts = Object.fromEntries(Object.entries(raw.catalogApi.modelFacts).map(([id, m]) => [id, modelRecord({ ...m, id, maxTokens: m?.maxTokens ?? m?.maxOutput })]).filter(([, m]) => m));
    }
    if (object(raw.catalogApi.modelFamilies)) out.catalogApi.modelFamilies = Object.fromEntries(Object.entries(raw.catalogApi.modelFamilies).filter(([, id]) => typeof id === "string"));
  }
  if (raw.version === 2) {
    out.version = 2;
    out.lastAttemptAt = timestamp(raw.lastAttemptAt);
    out.lastError = typeof raw.lastError === "string" ? raw.lastError : null;
    out.models = Array.isArray(raw.models) ? raw.models.map(modelRecord).filter(Boolean) : [];
    out.sources = {};
    for (const key of ["metadata", "zen", "bridge", "kilo"]) {
      const source = raw.sources?.[key];
      if (!object(source)) continue;
      out.sources[key] = {
        fetchedAt: timestamp(source.fetchedAt),
        lastAttemptAt: timestamp(source.lastAttemptAt),
        lastError: typeof source.lastError === "string" ? source.lastError : null,
        ...(Array.isArray(source.models) ? { models: source.models.map(modelRecord).filter(Boolean) } : {}),
      };
    }
    out.verification = {};
    if (object(raw.verification)) for (const [id, record] of Object.entries(raw.verification)) {
      const model = modelRecord({ ...record, id });
      if (!model) continue;
      out.verification[id] = Object.fromEntries(Object.entries(model).filter(([key]) => ["lastSuccessAt", "lastFailureAt", "lastFailureKind", "lastFailureStatus", "lastOutcome", "failureSourceCount", "verifiedProtocols"].includes(key)));
    }
  }
  return out;
}

export function loadCatalogCache() {
  try {
    return cleanCache(JSON.parse(fs.readFileSync(getCacheFilePath(), "utf8")));
  } catch (err) {
    if (err.code !== "ENOENT") log("debug", "Could not read model cache file", { error: err.message });
    return { fetchedAt: 0 };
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
