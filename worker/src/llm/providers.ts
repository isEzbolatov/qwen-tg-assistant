import type { AppConfig } from "../config/env";
import { LLMConfigurationError, type ProviderName } from "./types";

export type ReasoningMode = "none" | "low-only" | "cf-qwen" | "cf-gpt-oss" | "omit";
type Candidate = readonly [ProviderName, string];

export interface RouteTarget {
  readonly provider: ProviderName;
  readonly model: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly maxInputTokens?: number;
  readonly reasoningMode: ReasoningMode;
  readonly maxCompletionTokens?: number;
}

export const MODEL_ALIASES = ["smart", "ultra", "gpt120", "qwen", "cf", "gemini", "gemma", "default"] as const;

const SMART_NORMAL: readonly Candidate[] = [
  ["openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"],
  ["groq", "openai/gpt-oss-120b"],
  ["cf", "@cf/openai/gpt-oss-120b"],
  ["groq", "qwen/qwen3.8-27b"],
  ["cf", "@cf/qwen/qwen3.8-27b"],
  ["gemini", "gemini-flash-latest"],
  ["openrouter", "openrouter/free"],
];

const SMART_FAST: readonly Candidate[] = [
  ["groq", "openai/gpt-oss-120b"],
  ["cf", "@cf/openai/gpt-oss-120b"],
  ["groq", "qwen/qwen3.8-27b"],
  ["cf", "@cf/qwen/qwen3.8-27b"],
  ["openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"],
  ["gemini", "gemini-flash-latest"],
  ["openrouter", "openrouter/free"],
];

const TEXT_ALIASES: Readonly<Record<string, readonly Candidate[]>> = {
  ultra: [
    ["openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"],
    ["groq", "openai/gpt-oss-120b"],
    ["cf", "@cf/openai/gpt-oss-120b"],
    ["openrouter", "openrouter/free"],
  ],
  nemotron: [
    ["openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"],
    ["groq", "openai/gpt-oss-120b"],
    ["cf", "@cf/openai/gpt-oss-120b"],
    ["openrouter", "openrouter/free"],
  ],
  gpt120: [
    ["groq", "openai/gpt-oss-120b"],
    ["cf", "@cf/openai/gpt-oss-120b"],
    ["openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"],
  ],
  qwen: [
    ["groq", "qwen/qwen3.8-27b"],
    ["cf", "@cf/qwen/qwen3.8-27b"],
    ["openrouter", "openrouter/free"],
  ],
  cf: [
    ["cf", "@cf/openai/gpt-oss-120b"],
    ["cf", "@cf/qwen/qwen3.8-27b"],
    ["groq", "openai/gpt-oss-120b"],
  ],
  gemini: [
    ["gemini", "gemini-flash-latest"],
    ["groq", "openai/gpt-oss-120b"],
    ["cf", "@cf/qwen/qwen3.8-27b"],
    ["openrouter", "openrouter/free"],
  ],
  gemma: [
    ["openrouter", "google/gemma-4-31b-it:free"],
    ["openrouter", "openrouter/free"],
  ],
};

export const VISION_CHAIN: readonly Candidate[] = [
  ["cf", "@cf/qwen/qwen3.8-27b"],
  ["gemini", "gemini-flash-latest"],
  ["groq", "qwen/qwen3.8-27b"],
  ["openrouter", "openrouter/free"],
];

const ENDPOINTS: Readonly<Record<Exclude<ProviderName, "cf">, string>> = {
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
};

function providerApiKey(config: AppConfig, provider: Exclude<ProviderName, "cf">): string {
  if (provider === "groq") return config.groqApiKey;
  if (provider === "openrouter") return config.openrouterApiKey;
  return config.geminiApiKey;
}

function resolveReasoningMode(provider: ProviderName, model: string): ReasoningMode {
  if (provider === "cf") {
    if (model.includes("gpt-oss")) return "cf-gpt-oss";
    if (model.includes("qwen")) return "cf-qwen";
    return "omit";
  }
  if (provider === "groq") {
    if (model.includes("gpt-oss")) return "low-only";
    if (model.includes("qwen")) return "none";
    return "omit";
  }
  if (provider === "gemini") return "none";
  return "omit";
}

function inferCustomCandidates(raw: string): Candidate[] {
  const colon = raw.indexOf(":");
  if (colon > 0) {
    const prefix = raw.slice(0, colon).toLowerCase();
    const rest = raw.slice(colon + 1).trim();
    if (rest && (prefix === "openrouter" || prefix === "groq" || prefix === "cf" || prefix === "gemini")) {
      return [[prefix, rest]];
    }
  }
  if (raw.startsWith("@cf/")) return [["cf", raw]];
  if (raw.endsWith(":free") || raw.startsWith("openrouter/")) return [["openrouter", raw]];
  if (raw.startsWith("gemini")) return [["gemini", raw]];
  if (raw.startsWith("openai/gpt-oss") || raw.startsWith("qwen/qwen3.8")) return [["groq", raw]];
  return [["openrouter", raw], ["groq", raw]];
}

export interface RouteOptions {
  readonly modelOverride?: string | null;
  readonly isVision: boolean;
  readonly preferFast: boolean;
  readonly allowOpenrouter: boolean;
  readonly deepThink?: boolean;
}

export function resolveRoute(config: AppConfig, hasWorkersAi: boolean, opts: RouteOptions): RouteTarget[] {
  const smartList = opts.preferFast ? SMART_FAST : SMART_NORMAL;
  const raw = (opts.modelOverride ?? "").trim();
  const effectiveRaw = raw || config.defaultModel;
  const key = effectiveRaw.toLowerCase();
  const aliasTargets = Object.hasOwn(TEXT_ALIASES, key) ? TEXT_ALIASES[key] : undefined;

  const candidates: Candidate[] = [];
  if (opts.isVision) {
    if (raw && key !== "smart" && key !== "default" && !aliasTargets) {
      candidates.push(...inferCustomCandidates(raw));
    }
    candidates.push(...VISION_CHAIN);
  } else if (key === "smart" || key === "default") {
    candidates.push(...smartList);
  } else if (aliasTargets) {
    candidates.push(...aliasTargets);
  } else {
    candidates.push(...inferCustomCandidates(effectiveRaw), ...smartList);
  }

  const seen = new Set<string>();
  const targets: RouteTarget[] = [];
  for (const [provider, model] of candidates) {
    const id = `${provider}:${model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (provider === "openrouter" && !opts.allowOpenrouter) continue;

    if (provider === "cf") {
      if (!hasWorkersAi) continue;
      targets.push({
        provider,
        model,
        reasoningMode: resolveReasoningMode(provider, model),
        maxCompletionTokens: opts.deepThink ? 2500 : 1500,
      });
      continue;
    }

    const apiKey = providerApiKey(config, provider);
    if (!apiKey) continue;
    targets.push({
      provider,
      model,
      baseUrl: ENDPOINTS[provider],
      apiKey,
      maxInputTokens: provider === "groq" ? 5200 : undefined,
      reasoningMode: resolveReasoningMode(provider, model),
    });
  }

  if (targets.length === 0) {
    throw new LLMConfigurationError("Не настроены доступные ИИ-провайдеры.");
  }
  return targets;
}
