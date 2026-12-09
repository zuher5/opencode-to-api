import path from "node:path";
import { homedir } from "node:os";
import { resolveRuntimeConfig } from "./runtime-config.js";

const home = homedir();
const defaultDataDir = path.join(home, ".opencode-to-api");

// The dashboard is intentionally unauthenticated and therefore local-only.
// A non-loopback bind is refused at startup instead of being exposed to a LAN.
export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
export const isLoopbackHost = (host) => LOOPBACK_HOSTS.has(String(host ?? "").trim().toLowerCase());

export const config = {
  version: "1.9.0",
  port: Number(process.env.PORT || process.env.BANSOS_PORT) || 20129,
  // Never move to another port silently: the published address is the contract.
  portMaxAttempts: Number(process.env.PORT_MAX_ATTEMPTS ?? 0) || 0,
  host: process.env.HOST || process.env.BANSOS_HOST || "127.0.0.1",
  dataDir: process.env.DATA_DIR || process.env.BANSOS_DATA_DIR || defaultDataDir,
  localApiKey: resolveRuntimeConfig().localApiKey,
  adminAllowedHosts: (process.env.ADMIN_ALLOWED_HOSTS || "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean),
  debug: process.env.DEBUG === "1" || process.env.BANSOS_DEBUG === "1",
  upstreamOpenCode: process.env.UPSTREAM_OPENCODE || "https://opencode.ai",
  upstreamOpenCodeInference: process.env.UPSTREAM_OPENCODE_INFERENCE || "https://opencode.ai/inference/v1",
  upstreamOpenCodeCatalog: process.env.UPSTREAM_OPENCODE_CATALOG || "https://opencode.ai/zen/v1",
  opencodeCatalogApi: process.env.OPENCODE_CATALOG_URL || "https://models.opencode.ai/api.json",
  // The public gateway owns 20129 (the bridge's documented address); the Bun
  // bridge is an internal dependency and must listen on a different port.
  opencodeBridgeUrl: process.env.OPENCODE_BRIDGE_URL || "http://127.0.0.1:20130/v1",
  bridgeTimeoutMs: Number(process.env.BRIDGE_TIMEOUT_MS) || 3000,
  catalogRefreshMs: Number(process.env.CATALOG_REFRESH_MS) || 300_000,
  catalogTimeoutMs: Number(process.env.CATALOG_TIMEOUT_MS) || 10_000,
  catalogMaxAgeMs: Number(process.env.CATALOG_MAX_AGE_MS) || 900_000,
  modelVerificationMaxAgeMs: Number(process.env.MODEL_VERIFICATION_MAX_AGE_MS) || 86_400_000,
  kiloChatUrl: process.env.KILO_CHAT_URL || "https://api.kilo.ai/api/gateway/chat/completions",
  kiloModelsUrl: process.env.KILO_MODELS_URL || "https://api.kilo.ai/api/gateway/models",
  opencodeUaEnv: "BANSOS_OPENCODE_UA",
  opencodeUaFallback: "opencode/dev/0.0.0-dev-202610272228/opencode",
  timeoutMs: Number(process.env.TIMEOUT_MS) || 300_000,
  relayMaxTokens: 131_072,
};
