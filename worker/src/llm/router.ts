import { Buffer } from "node:buffer";
import type { AppConfig } from "../config/env";
import { fitMessagesToBudget } from "./budget";
import { stripThinking } from "./prompts";
import { resolveRoute, type RouteTarget } from "./providers";
import {
  LLMConfigurationError,
  LLMUnavailableError,
  type ChatMessagePayload,
  type ChatRequestOptions,
  type ContentPart,
  type LLMResponse,
  type LLMRouter,
  type ToolCall,
  type ToolDefinition,
} from "./types";

const FALLBACK_STATUSES = new Set([413, 429, 500, 502, 503, 504]);
const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo" as const;
const OPTIONAL_KEYS = ["reasoning_effort", "reasoning_format", "chat_template_kwargs"] as const;

function computeHopMs(deadlineMs: number | undefined, baseHopMs: number): number | null {
  if (deadlineMs === undefined) return baseHopMs;
  const rem = deadlineMs - Date.now();
  return rem >= 1500 ? Math.min(baseHopMs, rem) : null;
}

function attachImage(messages: readonly ChatMessagePayload[], imageDataUrl: string): ChatMessagePayload[] {
  const cloned = messages.map((m) => ({ ...m }));
  for (let i = cloned.length - 1; i >= 0; i -= 1) {
    const msg = cloned[i];
    if (msg?.role !== "user") continue;
    const parts: ContentPart[] = Array.isArray(msg.content)
      ? [...msg.content]
      : String(msg.content).trim()
        ? [{ type: "text", text: String(msg.content).trim() }]
        : [];
    parts.push({ type: "image_url", image_url: { url: imageDataUrl } });
    cloned[i] = { ...msg, content: parts };
    return cloned;
  }
  cloned.push({ role: "user", content: [{ type: "image_url", image_url: { url: imageDataUrl } }] });
  return cloned;
}

function parseToolCalls(rawCalls: unknown): ToolCall[] {
  if (!Array.isArray(rawCalls)) return [];
  const calls: ToolCall[] = [];
  for (let i = 0; i < rawCalls.length; i += 1) {
    const tc = rawCalls[i] as Record<string, unknown> | undefined;
    const fn = tc?.function as Record<string, unknown> | undefined;
    const name = typeof fn?.name === "string" ? fn.name.trim() : "";
    if (!name) continue;
    const rawArgs = fn?.arguments;
    const argumentsJson =
      rawArgs && typeof rawArgs === "object"
        ? JSON.stringify(rawArgs)
        : typeof rawArgs === "string" && rawArgs.trim()
          ? rawArgs
          : "{}";
    calls.push({ id: typeof tc?.id === "string" && tc.id ? tc.id : `call_${i}`, name, argumentsJson });
  }
  return calls;
}

function parseResponse(data: unknown, target: RouteTarget): LLMResponse | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;
  const choices = Array.isArray(obj.choices) ? obj.choices : null;
  const firstMsg = choices?.[0] && typeof choices[0] === "object"
    ? (choices[0] as Record<string, unknown>).message
    : undefined;

  const source = firstMsg && typeof firstMsg === "object" ? (firstMsg as Record<string, unknown>) : obj;
  const rawText = source.content ?? source.response;
  const text = typeof rawText === "string" ? stripThinking(rawText) : "";
  const toolCalls = parseToolCalls(source.tool_calls);
  if (!text && toolCalls.length === 0) return null;
  return { text, toolCalls, provider: target.provider, model: target.model };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("TimeoutError")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function stripRejectedParams(payload: Record<string, unknown>, errorBody: string): Record<string, unknown> | null {
  const next = { ...payload };
  let changed = false;
  for (const key of OPTIONAL_KEYS) {
    if (key in next) {
      delete next[key];
      changed = true;
    }
  }
  const lowered = errorBody.toLowerCase();
  if ("tools" in next && (lowered.includes("tool") || lowered.includes("function"))) {
    delete next.tools;
    changed = true;
  }
  return changed ? next : null;
}

function buildPayload(
  target: RouteTarget,
  messages: readonly ChatMessagePayload[],
  tools: readonly ToolDefinition[] | undefined,
  opts: ChatRequestOptions,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { model: target.model, messages };
  if (tools && tools.length > 0) payload.tools = tools;
  const effort = opts.deepThink ? "medium" : "low";
  const groqParsed = Boolean((tools && tools.length > 0) || opts.disableThinking);

  if (target.reasoningMode === "none") {
    if (target.provider === "groq" && groqParsed) payload.reasoning_format = "parsed";
    if (opts.disableThinking) payload.reasoning_effort = "none";
  } else if (target.reasoningMode === "low-only") {
    if (groqParsed) payload.reasoning_format = "parsed";
    payload.reasoning_effort = effort;
  } else if (target.reasoningMode === "cf-gpt-oss") {
    payload.reasoning_effort = effort;
    if (target.maxCompletionTokens) payload.max_completion_tokens = target.maxCompletionTokens;
  } else if (target.reasoningMode === "cf-qwen") {
    payload.reasoning_effort = effort;
    if (target.maxCompletionTokens) payload.max_completion_tokens = target.maxCompletionTokens;
    if (opts.disableThinking) payload.chat_template_kwargs = { enable_thinking: false };
  }
  return payload;
}

/** Multi-provider OpenAI-compat + Cloudflare Workers AI async LLM and STT router. */
export class CloudflareLLMRouter implements LLMRouter {
  constructor(
    private readonly config: AppConfig,
    private readonly ai?: Ai,
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private logWarn(event: string, target: RouteTarget, detail: string): void {
    console.warn(JSON.stringify({ event, provider: target.provider, model: target.model, detail }));
  }

  private async callWorkersAi(
    target: RouteTarget,
    messages: readonly ChatMessagePayload[],
    tools: readonly ToolDefinition[] | undefined,
    opts: ChatRequestOptions,
    hopMs: number,
  ): Promise<unknown> {
    if (!this.ai) return null;
    const input = buildPayload(target, messages, tools, opts);
    delete input.model;
    return await withTimeout(
      this.ai.run(target.model, input, { signal: AbortSignal.timeout(hopMs) }),
      hopMs,
    );
  }

  private async callHttpTarget(
    target: RouteTarget,
    initialPayload: Record<string, unknown>,
    deadlineMs: number | undefined,
    baseHopMs: number,
  ): Promise<unknown> {
    if (!target.baseUrl || !target.apiKey) return null;
    const url = `${target.baseUrl}/chat/completions`;
    let payload = initialPayload;
    let stripped = false;

    while (true) {
      const hopMs = computeHopMs(deadlineMs, baseHopMs);
      if (hopMs === null) return null;

      let resp: Response;
      const doFetch = this.fetchFn;
      try {
        resp = await doFetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${target.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(hopMs),
        });
      } catch (err) {
        this.logWarn("llm_network_error", target, err instanceof Error ? err.name : "Error");
        return null;
      }

      if (resp.status === 200) {
        try {
          return await resp.json();
        } catch {
          this.logWarn("llm_invalid_json", target, "json_parse");
          return null;
        }
      }
      if ((resp.status === 400 || resp.status === 422) && !stripped) {
        const body = await resp.text().catch(() => "");
        const next = stripRejectedParams(payload, body);
        if (next) {
          stripped = true;
          payload = next;
          continue;
        }
      } else {
        await resp.body?.cancel().catch(() => {});
      }
      this.logWarn(FALLBACK_STATUSES.has(resp.status) ? "llm_fallback" : "llm_http_error", target, `HTTP_${resp.status}`);
      return null;
    }
  }

  async chat(opts: ChatRequestOptions): Promise<LLMResponse> {
    const targets = resolveRoute(this.config, Boolean(this.ai), {
      modelOverride: opts.modelOverride,
      isVision: Boolean(opts.imageDataUrl),
      preferFast: Boolean(opts.preferFast),
      taskProfile: opts.taskProfile,
      allowOpenrouter: opts.allowOpenrouterFallback ?? true,
      deepThink: opts.deepThink,
    });
    const prepared = opts.imageDataUrl ? attachImage(opts.messages, opts.imageDataUrl) : [...opts.messages];
    const baseHopMs = opts.hopTimeoutMs ?? (opts.deepThink ? 16_000 : 11_000);

    for (const target of targets) {
      const hopMs = computeHopMs(opts.deadlineMs, baseHopMs);
      if (hopMs === null) break;

      let targetMessages = prepared;
      if (target.maxInputTokens) {
        const fitted = fitMessagesToBudget(prepared, target.maxInputTokens, opts.tools);
        if (!fitted.fits) {
          this.logWarn("llm_budget_skip", target, "exceeds_tpm_budget");
          continue;
        }
        targetMessages = fitted.messages;
      }

      try {
        const data = target.provider === "cf"
          ? await this.callWorkersAi(target, targetMessages, opts.tools, opts, hopMs)
          : await this.callHttpTarget(target, buildPayload(target, targetMessages, opts.tools, opts), opts.deadlineMs, baseHopMs);
        const parsed = parseResponse(data, target);
        if (parsed) return parsed;
      } catch (err) {
        this.logWarn("llm_target_error", target, err instanceof Error ? err.name : "Error");
      }
    }
    throw new LLMUnavailableError("Все доступные бесплатные модели временно перегружены или недоступны.");
  }

  async transcribe(audioBytes: Uint8Array, filename: string, mimeType: string, deadlineMs?: number): Promise<string> {
    if (!this.config.groqApiKey && !this.ai) {
      throw new LLMConfigurationError("Для распознавания голоса требуется GROQ_API_KEY или Workers AI.");
    }
    const hopMs = computeHopMs(deadlineMs, 12_000);
    if (hopMs === null) throw new LLMUnavailableError("Недостаточно времени для распознавания речи.");

    if (this.config.groqApiKey) {
      try {
        const form = new FormData();
        form.append("model", "whisper-large-v3-turbo");
        form.append("response_format", "json");
        form.append("file", new Blob([audioBytes], { type: mimeType }), filename);
        const doFetch = this.fetchFn;
        const resp = await doFetch("https://api.groq.com/openai/v1/audio/transcriptions", {
          method: "POST",
          headers: { Authorization: `Bearer ${this.config.groqApiKey}` },
          body: form,
          signal: AbortSignal.timeout(hopMs),
        });
        if (resp.status === 200) {
          const payload = (await resp.json()) as { text?: unknown };
          const text = typeof payload.text === "string" ? payload.text.trim() : "";
          if (text) return text;
        } else {
          await resp.body?.cancel().catch(() => {});
          console.warn(JSON.stringify({ event: "stt_groq_fallback", detail: `HTTP_${resp.status}` }));
        }
      } catch (err) {
        console.warn(JSON.stringify({ event: "stt_groq_fallback", detail: err instanceof Error ? err.name : "Error" }));
      }
    }

    const cfHop = computeHopMs(deadlineMs, 12_000);
    if (this.ai && cfHop !== null) {
      try {
        const out = await withTimeout(
          this.ai.run(WHISPER_MODEL, { audio: Buffer.from(audioBytes).toString("base64") }, { signal: AbortSignal.timeout(cfHop) }),
          cfHop,
        );
        const text = typeof out?.text === "string" ? out.text.trim() : "";
        if (text) return text;
      } catch (err) {
        console.warn(JSON.stringify({ event: "stt_cf_error", detail: err instanceof Error ? err.name : "Error" }));
      }
    }
    throw new LLMUnavailableError("Не удалось распознать голосовое сообщение.");
  }
}
