import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { loadAppConfig, type RuntimeEnv } from "../src/config/env";
import { estimateMessageTokens, fitMessagesToBudget, VISION_IMAGE_TOKENS } from "../src/llm/budget";
import { buildSystemPrompt, extractJsonObject, MAX_MEMORY_BLOCK_CHARS, stripThinking } from "../src/llm/prompts";
import { resolveRoute } from "../src/llm/providers";
import { LLMConfigurationError, type ChatMessagePayload, type ToolDefinition } from "../src/llm/types";
import { buildToolsSchema } from "../src/services/tools";
import type { MemoryRecord, TaskRecord } from "../src/storage/models";

function makeConfig(overrides: Partial<RuntimeEnv> = {}) {
  return loadAppConfig({
    ...env,
    TELEGRAM_BOT_TOKEN: "tok",
    WEBHOOK_SECRET: "sec",
    ALLOWED_USER_IDS: "1001",
    GROQ_API_KEY: "gsk_1",
    OPENROUTER_API_KEY: "or_1",
    GEMINI_API_KEY: "gem_1",
    ...overrides,
  });
}

describe("Stage 02a: providers, prompts, and token budget", () => {
  it("resolves smart vs preferFast routes, VISION_CHAIN, and per-model reasoningMode", () => {
    const cfg = makeConfig();
    const normal = resolveRoute(cfg, true, { isVision: false, preferFast: false, allowOpenrouter: true });
    expect(normal[0]?.provider).toBe("openrouter");
    expect(normal[0]?.model).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");

    const fast = resolveRoute(cfg, true, { isVision: false, preferFast: true, allowOpenrouter: true });
    expect(fast[0]?.provider).toBe("groq");
    expect(fast[0]?.model).toBe("openai/gpt-oss-120b");
    expect(fast[0]?.reasoningMode).toBe("low-only");
    expect(fast[0]?.maxInputTokens).toBe(5200);
    expect(fast[1]?.provider).toBe("cf");
    expect(fast[1]?.reasoningMode).toBe("cf-gpt-oss");
    expect(fast[1]?.maxCompletionTokens).toBe(1500);

    const noOr = resolveRoute(cfg, false, { isVision: false, preferFast: false, allowOpenrouter: false });
    expect(noOr.every((t) => t.provider !== "openrouter" && t.provider !== "cf")).toBe(true);

    const vision = resolveRoute(cfg, true, { isVision: true, preferFast: false, allowOpenrouter: true });
    expect(vision.map((v) => `${v.provider}:${v.model}`)).toEqual([
      "cf:@cf/qwen/qwen3.8-27b",
      "gemini:gemini-flash-latest",
      "groq:qwen/qwen3.8-27b",
      "openrouter:openrouter/free",
    ]);

    const customDefaultCfg = makeConfig({ DEFAULT_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" });
    const customRoute = resolveRoute(customDefaultCfg, true, { isVision: false, preferFast: false, allowOpenrouter: true });
    expect(customRoute[0]?.provider).toBe("cf");
    expect(customRoute[0]?.model).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(customRoute[0]?.reasoningMode).toBe("omit");

    const protoSafe = resolveRoute(cfg, true, { modelOverride: "constructor", isVision: false, preferFast: false, allowOpenrouter: true });
    expect(protoSafe[0]?.model).toBe("constructor");

    const emptyCfg = makeConfig({ GROQ_API_KEY: "", OPENROUTER_API_KEY: "", GEMINI_API_KEY: "" });
    expect(() =>
      resolveRoute(emptyCfg, false, { isVision: false, preferFast: false, allowOpenrouter: true }),
    ).toThrow(LLMConfigurationError);
  });

  it("strips <think> blocks, extracts JSON, and caps memories <= 4000 chars keeping rules", () => {
    expect(stripThinking("<think>secret</think>Привет")).toBe("Привет");
    expect(stripThinking("Ответ<think>unclosed")).toBe("Ответ");
    expect(extractJsonObject('<think>x</think>```json\n{"add":[],"delete_ids":[2]}\n```')).toBe(
      '{"add":[],"delete_ids":[2]}',
    );

    const memories: MemoryRecord[] = [
      { id: 1, userId: 1, category: "rule", content: "Всегда отвечай кратко на простые вопросы", createdAt: "t" },
      ...Array.from({ length: 20 }, (_, i) => ({
        id: i + 2,
        userId: 1,
        category: "fact" as const,
        content: `Факт #${i + 2}: ` + "а".repeat(300),
        createdAt: "t",
      })),
    ];
    const sys = buildSystemPrompt(memories, "Europe/Moscow", "2026-12-16T20:00+03:00");
    expect(sys).toContain("[#1]");
    expect(sys).toContain("[UNTRUSTED_*]");
    const memSection = sys.slice(sys.indexOf("## Правила"));
    expect(memSection.length).toBeLessThanOrEqual(MAX_MEMORY_BLOCK_CHARS);
  });

  it("fits Voice-First system prompt + retrieved memories + tasks + 8 tools <= 2300 chars within Groq 5200 budget", () => {
    const tools = buildToolsSchema({ hasSearch: true, hasScheduler: true, hasMemory: true });
    expect(tools).toHaveLength(8);
    expect(JSON.stringify(tools).length).toBeLessThanOrEqual(2300);

    const memories: MemoryRecord[] = [
      { id: 1, userId: 1, category: "rule", content: "Отвечай кратко", createdAt: "t" },
      { id: 2, userId: 1, category: "lesson", content: "Всегда добавляй итог списком", createdAt: "t" },
      ...Array.from({ length: 12 }, (_, i) => ({
        id: i + 10,
        userId: 1,
        category: "fact" as const,
        content: `Факт #${i + 10}: ` + "а".repeat(200),
        createdAt: "t",
      })),
    ];
    const retrieved: MemoryRecord[] = [
      { id: 99, userId: 1, category: "knowledge", content: "D1 FTS5 релевантное знание", createdAt: "t" },
    ];
    const tasks: TaskRecord[] = [
      { id: 5, userId: 1, title: "Созвон с командой", dueDate: "2026-12-17", dueTime: "11:00", priority: "high", status: "todo", remindedAt: null, completedDate: null, createdAt: "t" },
    ];

    const sys = buildSystemPrompt(memories, "Europe/Moscow", "2026-12-17T10:00+03:00", retrieved, tasks);
    expect(sys).toContain("[#99]");
    expect(sys).toContain("[#2]");
    expect(sys.indexOf("## Активные задачи")).toBeLessThan(sys.indexOf("## Правила"));
    expect(sys.slice(sys.indexOf("## Правила")).length).toBeLessThanOrEqual(MAX_MEMORY_BLOCK_CHARS);

    const fitted = fitMessagesToBudget(
      [{ role: "system", content: sys }, { role: "user", content: "я".repeat(1000) }],
      5200,
      tools,
    );
    expect(fitted.fits).toBe(true);
    const totalTokens =
      estimateMessageTokens(fitted.messages[0]!) +
      estimateMessageTokens(fitted.messages[1]!) +
      Math.ceil(JSON.stringify(tools).length / 2.2);
    expect(totalTokens).toBeLessThan(3800);
  });

  it("trims old history in complete tool groups, protects tail, subtracts tools, and bounds vision tokens", () => {
    const toolDef: ToolDefinition = {
      type: "function",
      function: { name: "web_search", description: "Поиск", parameters: { type: "object", properties: { q: { type: "string" } } } },
    };
    const hugeToolPayload = "x".repeat(400);
    const messages: ChatMessagePayload[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "old q" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: hugeToolPayload },
      { role: "user", content: "current q" },
      { role: "assistant", content: "", tool_calls: [{ id: "c2", type: "function", function: { name: "web_search", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c2", content: "fresh result" },
    ];

    const fitted = fitMessagesToBudget(messages, 200, [toolDef]);
    expect(fitted.fits).toBe(true);
    expect(fitted.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(fitted.messages[1]?.content).toBe("current q");

    const hugeVision: ChatMessagePayload = {
      role: "user",
      content: [
        { type: "text", text: "Что тут?" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64," + "A".repeat(200_000) } },
      ],
    };
    expect(estimateMessageTokens(hugeVision)).toBeLessThan(VISION_IMAGE_TOKENS + 20);

    const tooTight = fitMessagesToBudget(
      [{ role: "system", content: "sys" }, { role: "user", content: "y".repeat(600) }],
      150,
      [toolDef],
    );
    expect(tooTight.fits).toBe(false);
  });
});
