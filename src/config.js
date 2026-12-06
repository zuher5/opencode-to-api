import path from "node:path";
import { homedir } from "node:os";

const home = homedir();
const defaultDataDir = path.join(home, ".opencode-to-api");

export const config = {
  version: "1.8.0",
  port: Number(process.env.PORT || process.env.BANSOS_PORT) || 18080,
  portMaxAttempts: 20,
  host: process.env.HOST || process.env.BANSOS_HOST || "127.0.0.1",
  dataDir: process.env.DATA_DIR || process.env.BANSOS_DATA_DIR || defaultDataDir,
  localApiKey: (process.env.LOCAL_API_KEY || process.env.BANSOS_API_KEY || "sk-2004").trim(),
  adminAllowedHosts: (process.env.ADMIN_ALLOWED_HOSTS || "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean),
  debug: process.env.DEBUG === "1" || process.env.BANSOS_DEBUG === "1",
  upstreamOpenCode: process.env.UPSTREAM_OPENCODE || "https://opencode.ai",
  upstreamOpenCodeInference: process.env.UPSTREAM_OPENCODE_INFERENCE || "https://opencode.ai/inference/v1",
  upstreamOpenCodeCatalog: process.env.UPSTREAM_OPENCODE_CATALOG || "https://opencode.ai/zen/v1",
  opencodeCatalogApi: process.env.OPENCODE_CATALOG_URL || "https://models.opencode.ai/api.json",
  opencodeBridgeUrl: process.env.OPENCODE_BRIDGE_URL || "http://127.0.0.1:20129/v1",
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
