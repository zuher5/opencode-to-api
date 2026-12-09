import { config } from "../config.js";

let activeLocalApiKey = "";

export function initLocalAuth() {
  // The shared resolver supplies a permanent configured key or the documented
  // compatibility default. A broken configuration must never rotate identity.
  if (typeof config.localApiKey !== 'string' || !config.localApiKey.trim()) {
    throw new Error('Local API key is not configured');
  }
  activeLocalApiKey = config.localApiKey;

  return activeLocalApiKey;
}

export function getLocalApiKey() {
  if (!activeLocalApiKey) {
    return initLocalAuth();
  }
  return activeLocalApiKey;
}

export function validateLocalAuth(req) {
  const expectedKey = getLocalApiKey();
  if (!expectedKey) return { valid: true };

  // 1. Authorization: Bearer <token>
  const authHeader = req.headers["authorization"] || "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token === expectedKey) return { valid: true };
  }

  // 2. x-api-key
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim() === expectedKey) {
    return { valid: true };
  }

  // 3. Query string api_key
  try {
    const parsedUrl = new URL(req.url, "http://127.0.0.1");
    const queryKey = parsedUrl.searchParams.get("api_key");
    if (queryKey && queryKey.trim() === expectedKey) {
      return { valid: true };
    }
  } catch {}

  return {
    valid: false,
    message: "Invalid or missing API key. Provide Authorization: Bearer <local_key>",
  };
}
