import fs from "node:fs";

// Offline audit evidence is a startup snapshot; live discovery owns availability.
export const CATALOG_BOOTSTRAP = JSON.parse(
  fs.readFileSync(new URL("./bootstrap.json", import.meta.url), "utf8"),
);

export const OPENCODE_MODELS = CATALOG_BOOTSTRAP.models
  .filter((model) => model.lastSuccessAt && !model.excluded)
  .map((model) => ({ ...model, api: "openai-completions" }));

// Retain the eight existing Kilo definitions as an offline fallback. These
// historical definitions are not evidence of a recent successful request.
export const KILO_MODELS = [
  {
    id: "kilo-auto/free",
    name: "Kilo Auto Free",
    reasoning: false,
    contextWindow: 256_000,
    maxTokens: 10_000,
    api: "openai-completions",
    input: ["text"],
    source: "kilo",
  },
  {
    id: "nvidia/nemotron-3-ultra-550b-a55b:free",
    name: "Nemotron 3 Ultra Free",
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    api: "openai-completions",
    input: ["text"],
    thinkingFormat: "openrouter",
    source: "kilo",
  },
  {
    id: "dots-studio/dots-3-note-preview:free",
    name: "Dots3-Note Preview Free",
    reasoning: true,
    contextWindow: 512_000,
    maxTokens: 460_800,
    api: "openai-completions",
    input: ["text", "image"],
    thinkingFormat: "openrouter",
    source: "kilo",
  },
  {
    id: "cohere/north-mini-code:free",
    name: "North Mini Code Free",
    reasoning: false,
    contextWindow: 256_000,
    maxTokens: 64_000,
    api: "openai-completions",
    input: ["text"],
    source: "kilo",
  },
  {
    id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
    name: "Nemotron 3 Nano Omni Free",
    reasoning: true,
    contextWindow: 256_000,
    maxTokens: 65_536,
    api: "openai-completions",
    input: ["text", "image"],
    thinkingFormat: "openrouter",
    source: "kilo",
  },
  {
    id: "openrouter/free",
    name: "OpenRouter Free (auto)",
    reasoning: false,
    contextWindow: 200_000,
    maxTokens: 65_536,
    api: "openai-completions",
    input: ["text", "image"],
    source: "kilo",
  },
  {
    id: "nvidia/nemotron-3.5-lightning:free",
    name: "Nemotron 3.5 Lightning Free",
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    api: "openai-completions",
    input: ["text"],
    thinkingFormat: "openrouter",
    source: "kilo",
  },
  {
    id: "nvidia/nemotron-3.5-super-vl:free",
    name: "Nemotron 3.5 Super VL Free",
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    api: "openai-completions",
    input: ["text", "image"],
    thinkingFormat: "openrouter",
    source: "kilo",
  },
];

export const ALL_KNOWN_MODELS = [...OPENCODE_MODELS, ...KILO_MODELS];
export const KILO_MODEL_IDS = new Set(KILO_MODELS.map((m) => m.id));
export const OPENCODE_MODEL_IDS = new Set(OPENCODE_MODELS.map((m) => m.id));

// The public proxy supports chat/completions only.
export const OPENCODE_RESPONSES_MODELS = new Set();
