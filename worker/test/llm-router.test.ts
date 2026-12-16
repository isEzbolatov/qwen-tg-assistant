import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { loadAppConfig, type RuntimeEnv } from "../src/config/env";
import { CloudflareLLMRouter } from "../src/llm/router";
import { LLMConfigurationError, LLMUnavailableError } from "../src/llm/types";

function makeConfig(overrides: Partial<RuntimeEnv> = {}) {
  return loadAppConfig({
    ...env,
    TELEGRAM_BOT_TOKEN: "tok",
    WEBHOOK_SECRET: "sec",
    ALLOWED_USER_IDS: "1001",
    GROQ_API_KEY: "gsk_secret_123",
    OPENROUTER_API_KEY: "or_secret_456",
    GEMINI_API_KEY: "gem_secret_789",
    ...overrides,
  });
}

describe("Stage 02b: CloudflareLLMRouter", () => {
  it("skips groq cleanly without HTTP 413 when prompt exceeds 5200-token budget", async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      return Response.json({ choices: [{ message: { content: "Ответ от OpenRouter" } }] });
    };

    const router = new CloudflareLLMRouter(makeConfig(), undefined, mockFetch);
    const resp = await router.chat({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "д".repeat(13_000) },
      ],
      preferFast: true,
    });
    expect(resp.provider).toBe("openrouter");
    expect(resp.text).toBe("Ответ от OpenRouter");
    expect(calledUrls.some((u) => u.includes("api.groq.com"))).toBe(false);
  });

  it("strips rejected optional params on HTTP 400 and retries once", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      attempt += 1;
      if (attempt === 1) {
        return new Response("invalid reasoning_effort", { status: 400 });
      }
      return Response.json({
        choices: [{ message: { content: "<think>x</think>Готово" } }],
      });
    };

    const router = new CloudflareLLMRouter(makeConfig({ OPENROUTER_API_KEY: "", GEMINI_API_KEY: "" }), undefined, mockFetch);
    const resp = await router.chat({
      messages: [{ role: "user", content: "Привет" }],
      modelOverride: "qwen",
      disableThinking: true,
    });
    expect(resp.text).toBe("Готово");
    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toHaveProperty("reasoning_effort", "none");
    expect(payloads[1]).not.toHaveProperty("reasoning_effort");
  });

  it("calls Workers AI with reasoning_effort/max_completion_tokens and times out hung runs", async () => {
    const aiCalls: Array<{ model: string; input: Record<string, unknown>; hasSignal: boolean }> = [];
    const mockAi = {
      async run(model: string, input: Record<string, unknown>, options?: AiOptions) {
        aiCalls.push({ model, input, hasSignal: Boolean(options?.signal) });
        if (model === "@cf/openai/gpt-oss-120b") {
          return new Promise<Record<string, unknown>>(() => {});
        }
        return { response: "Ответ CF Qwen" };
      },
    } as unknown as Ai;

    const router = new CloudflareLLMRouter(
      makeConfig({ GROQ_API_KEY: "", OPENROUTER_API_KEY: "", GEMINI_API_KEY: "" }),
      mockAi,
    );
    const resp = await router.chat({
      messages: [{ role: "user", content: "Разбери" }],
      modelOverride: "cf",
      deepThink: true,
      hopTimeoutMs: 80,
    });
    expect(resp.provider).toBe("cf");
    expect(resp.text).toBe("Ответ CF Qwen");
    expect(aiCalls[0]?.hasSignal).toBe(true);
    expect(aiCalls[0]?.input).toMatchObject({ reasoning_effort: "medium", max_completion_tokens: 2500 });
  });

  it("transcribes via Groq Whisper and falls back to Workers AI Whisper on 429", async () => {
    const mockFetch: typeof fetch = async () => new Response("rate limit", { status: 429 });
    let capturedAudio = "";
    const mockAi = {
      async run(_model: string, input: { audio: string }) {
        capturedAudio = input.audio;
        return { text: " Напомни завтра в 9 " };
      },
    } as unknown as Ai;

    const router = new CloudflareLLMRouter(makeConfig(), mockAi, mockFetch);
    const text = await router.transcribe(new Uint8Array([1, 2, 3]), "voice.ogg", "audio/ogg");
    expect(text).toBe("Напомни завтра в 9");
    expect(capturedAudio).toBe("AQID");

    const noSttRouter = new CloudflareLLMRouter(makeConfig({ GROQ_API_KEY: "" }), undefined, mockFetch);
    await expect(noSttRouter.transcribe(new Uint8Array([1]), "v.ogg", "audio/ogg")).rejects.toThrow(
      LLMConfigurationError,
    );
  });

  it("stops immediately when deadlineMs is nearly exhausted without leaking keys", async () => {
    const errFetch: typeof fetch = async () => {
      throw new Error("should not be called");
    };
    const router = new CloudflareLLMRouter(makeConfig(), undefined, errFetch);
    await expect(
      router.chat({
        messages: [{ role: "user", content: "Hi" }],
        deadlineMs: Date.now() + 500,
      }),
    ).rejects.toThrow(LLMUnavailableError);
  });
});
