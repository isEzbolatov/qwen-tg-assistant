import type { AppConfig } from "../config/env";
import {
  MODEL_ALIASES,
  SMART_CODE,
  SMART_FAST,
  SMART_LONG,
  SMART_NORMAL,
  TEXT_ALIASES,
  VISION_CHAIN,
  classifyTaskProfile,
  type Candidate,
} from "./modelChains";
import { LLMConfigurationError, type ProviderName, type TaskProfile } from "./types";

export { MODEL_ALIASES, VISION_CHAIN, classifyTaskProfile };

export type ReasoningMode = "none" | "low-only" | "cf-qwen" | "cf-gpt-oss" | "omit";

export interface RouteTarget {
  readonly provider: ProviderName;
  readonly model: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly maxInputTokens?: number;
  readonly reasoningMode: ReasoningMode;
  readonly maxCompletionTokens?: number;
}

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

const SMART_BY_PROFILE = {
  fast: SMART_FAST,
  code: SMART_CODE,
  deep: SMART_NORMAL,
  long: SMART_LONG,
} as const;

function pickSmartChain(preferFast: boolean, taskProfile?: TaskProfile): readonly Candidate[] {
  if (preferFast) return SMART_FAST;
  return taskProfile ? SMART_BY_PROFILE[taskProfile] : SMART_NORMAL;
}

export interface RouteOptions {
  readonly modelOverride?: string | null;
  readonly isVision: boolean;
  readonly preferFast: boolean;
  readonly taskProfile?: TaskProfile;
  readonly allowOpenrouter: boolean;
  readonly deepThink?: boolean;
}

export function resolveRoute(config: AppConfig, hasWorkersAi: boolean, opts: RouteOptions): RouteTarget[] {
  const smartList = pickSmartChain(opts.preferFast, opts.taskProfile);
  const raw = (opts.modelOverride ?? "").trim();
  const effectiveRaw = raw || config.defaultModel;
  const key = effectiveRaw.toLowerCase();
  const isSmartKey = key === "smart" || key === "default" || key === "auto";
  const aliasTargets = Object.hasOwn(TEXT_ALIASES, key) ? TEXT_ALIASES[key] : undefined;

  const candidates: Candidate[] = [];
  if (opts.isVision) {
    if (raw && !isSmartKey && !aliasTargets) candidates.push(...inferCustomCandidates(raw));
    candidates.push(...VISION_CHAIN);
  } else if (isSmartKey) {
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
