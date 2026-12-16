import type { ProviderName, TaskProfile } from "./types";

export type Candidate = readonly [ProviderName, string];

export const MODEL_ALIASES = [
  "smart",
  "auto",
  "ultra",
  "glm",
  "gpt120",
  "qwen",
  "cf",
  "gemini",
  "gemma",
  "default",
] as const;

export const SMART_NORMAL: readonly Candidate[] = [
  ["openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"],
  ["openrouter", "z-ai/glm-5.3:free"],
  ["groq", "openai/gpt-oss-120b"],
  ["cf", "@cf/openai/gpt-oss-120b"],
  ["gemini", "gemini-flash-latest"],
  ["groq", "qwen/qwen3.8-27b"],
  ["cf", "@cf/qwen/qwen3.8-27b"],
  ["openrouter", "openrouter/free"],
];

export const SMART_FAST: readonly Candidate[] = [
  ["groq", "openai/gpt-oss-120b"],
  ["cf", "@cf/openai/gpt-oss-120b"],
  ["groq", "qwen/qwen3.8-27b"],
  ["cf", "@cf/qwen/qwen3.8-27b"],
  ["openrouter", "z-ai/glm-5.3:free"],
  ["openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"],
  ["gemini", "gemini-flash-latest"],
  ["openrouter", "openrouter/free"],
];

export const SMART_CODE: readonly Candidate[] = [
  ["groq", "qwen/qwen3.8-27b"],
  ["groq", "openai/gpt-oss-120b"],
  ["openrouter", "z-ai/glm-5.3:free"],
  ["cf", "@cf/qwen/qwen3.8-27b"],
  ["openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"],
  ["gemini", "gemini-flash-latest"],
  ["openrouter", "openrouter/free"],
];

export const SMART_LONG: readonly Candidate[] = [
  ["gemini", "gemini-flash-latest"],
  ["openrouter", "z-ai/glm-5.3:free"],
  ["openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"],
  ["cf", "@cf/openai/gpt-oss-120b"],
  ["cf", "@cf/qwen/qwen3.8-27b"],
  ["openrouter", "openrouter/free"],
  ["groq", "openai/gpt-oss-120b"],
];

export const TEXT_ALIASES: Readonly<Record<string, readonly Candidate[]>> = {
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
  glm: [
    ["openrouter", "z-ai/glm-5.3:free"],
    ["groq", "openai/gpt-oss-120b"],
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

const CODE_LATIN_RE =
  /```|\b(?:code|bug|stacktrace|traceback|sql|json|yaml|typescript|javascript|python|regex|refactor|mermaid|diagram|flowchart|sequence|gantt|mindmap)\b/i;
const CODE_CYR_RE =
  /(?:^|[^\p{L}])(?:код\p{L}*|баг\p{L}*|ошибк\p{L}*|скрипт\p{L}*|функци\p{L}*|архитектур\p{L}*|рефактор\p{L}*|схем\p{L}*|диаграмм\p{L}*|блок-?схем\p{L}*|майндм[аэ]п\p{L}*)(?=$|[^\p{L}])/iu;
const DEEP_LATIN_RE = /\b(?:analy[sz]e|compare|strategy|trade-?off)\b/i;
const DEEP_CYR_RE =
  /(?:^|[^\p{L}])(?:подробн\p{L}*|глубок\p{L}*|проанализиру\p{L}*|анализ\p{L}*|сравни\p{L}*|стратеги\p{L}*|пошагов\p{L}*|плюсы и минусы|декомпози\p{L}*)(?=$|[^\p{L}])/iu;

export function classifyTaskProfile(text: string, deepThink?: boolean): TaskProfile {
  if (deepThink) return "deep";
  const cleaned = text.trim();
  if (cleaned.length >= 2500) return "long";
  if (CODE_LATIN_RE.test(cleaned) || CODE_CYR_RE.test(cleaned)) return "code";
  if (cleaned.length >= 500 || DEEP_LATIN_RE.test(cleaned) || DEEP_CYR_RE.test(cleaned)) return "deep";
  return "fast";
}
