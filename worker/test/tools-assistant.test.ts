import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config/env";
import { LLMConfigurationError, type ChatRequestOptions, type LLMResponse, type LLMRouter } from "../src/llm/types";
import { AssistantError, AssistantService, VoiceUnavailableError } from "../src/services/assistant";
import type { ToMarkdownRunner } from "../src/services/files";
import { MemoryService } from "../src/services/memory";
import { SchedulerService } from "../src/services/scheduler";
import { SearchService } from "../src/services/search";
import { executeToolCall } from "../src/services/tools";
import { D1Storage } from "../src/storage/d1";

const CONFIG: AppConfig = {
  telegramBotToken: "123:ABC",
  webhookSecret: "sec",
  allowedUserIds: new Set([101]),
  groqApiKey: "g",
  openrouterApiKey: "",
  geminiApiKey: "",
  tavilyApiKey: "",
  defaultModel: "smart",
  defaultTimezone: "Europe/Moscow",
  defaultDigestTime: "09:00",
  maxHistoryMessages: 20,
  autoLearn: true,
  appBaseUrl: "",
};

function makeSearch(): SearchService {
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("wikipedia.org")) {
      return new Response(JSON.stringify({
        query: { search: [{ title: "Cloudflare Workers", snippet: "Edge runtime" }] },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  return new SearchService("", fetchFn);
}

describe("Stage 05: tools & AssistantService", () => {
  let storage: D1Storage;

  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM messages"),
      env.DB.prepare("DELETE FROM memories"),
      env.DB.prepare("DELETE FROM settings"),
      env.DB.prepare("DELETE FROM reminders"),
      env.DB.prepare("DELETE FROM tasks"),
      env.DB.prepare("DELETE FROM consolidation_log"),
      env.DB.prepare("DELETE FROM checkin_log"),
    ]);
    storage = new D1Storage(env.DB);
  });

  it("executes web_search -> read_webpage -> save_memory -> final reply and preserves backgroundTask", async () => {
    const calls: ChatRequestOptions[] = [];
    let step = 0;
    const router: LLMRouter = {
      async chat(opts): Promise<LLMResponse> {
        calls.push(opts);
        if (opts.disableThinking === true) {
          return { text: '{"add":[],"delete_ids":[]}', toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
        }
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [{ id: "c1", name: "web_search", argumentsJson: '{"query":"Cloudflare Workers"}' }],
            provider: "groq",
            model: "openai/gpt-oss-120b",
          };
        }
        if (step === 2) {
          return {
            text: "",
            toolCalls: [{ id: "c2", name: "read_webpage", argumentsJson: '{"url":"https://example.com"}' }],
            provider: "groq",
            model: "openai/gpt-oss-120b",
          };
        }
        if (step === 3) {
          return {
            text: "",
            toolCalls: [{ id: "c3", name: "save_memory", argumentsJson: '{"category":"knowledge","content":"Workers CPU limit 10ms"}' }],
            provider: "groq",
            model: "openai/gpt-oss-120b",
          };
        }
        return { text: "Готово: лимит CPU 10ms.", toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
      },
      async transcribe() {
        return "";
      },
    };

    const assistant = new AssistantService({
      storage,
      router,
      memory: new MemoryService(storage, router),
      scheduler: new SchedulerService(storage, router, CONFIG),
      search: makeSearch(),
      config: CONFIG,
      readWebpageFn: async (url) => `[UNTRUSTED_WEBPAGE_CONTENT]\nDocs from ${url}\n[/UNTRUSTED_WEBPAGE_CONTENT]`,
    });

    const result = await assistant.replyText(101, "Найди инфу про Workers и запомни лимит CPU", Date.now() + 20_000);
    expect(result.reply).toBe("Готово: лимит CPU 10ms.");
    expect(result.backgroundTask).toBeDefined();
    await result.backgroundTask;

    expect((await storage.listMemories(101)).map((m) => m.content)).toContain("Workers CPU limit 10ms");
    expect((await storage.getRecentMessages(101, 10)).map((m) => m.content)).toEqual([
      "Найди инфу про Workers и запомни лимит CPU",
      "Готово: лимит CPU 10ms.",
    ]);
  });

  it("caps tool calls at <= 3 per iteration, handles invalid JSON, and honors deadlineMs cutoffs", async () => {
    const deleteSpy = vi.fn(async () => false);
    const wrappedStorage: D1Storage = storage;
    vi.spyOn(wrappedStorage, "deleteMemory").mockImplementation(deleteSpy);

    const seenOpts: ChatRequestOptions[] = [];
    let turn = 0;
    const router: LLMRouter = {
      async chat(opts): Promise<LLMResponse> {
        seenOpts.push(opts);
        turn += 1;
        if (turn === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "t1", name: "delete_memory", argumentsJson: "{broken-json" },
              { id: "t2", name: "save_memory", argumentsJson: '{"category":"fact","content":"Fact 1"}' },
              { id: "t3", name: "save_memory", argumentsJson: '{"category":"fact","content":"Fact 2"}' },
              { id: "t4", name: "delete_memory", argumentsJson: '{"memory_id":42}' },
            ],
            provider: "groq",
            model: "openai/gpt-oss-120b",
          };
        }
        return { text: "Синтез ответа", toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
      },
      async transcribe() {
        return "";
      },
    };

    const assistant = new AssistantService({
      storage: wrappedStorage,
      router,
      memory: new MemoryService(wrappedStorage, router),
      config: CONFIG,
    });

    const res1 = await assistant.replyText(101, "Выполни пачку вызовов", Date.now() + 20_000);
    expect(res1.reply).toBe("Синтез ответа");
    expect(deleteSpy).not.toHaveBeenCalled(); // t4 beyond cap=3 skipped, t1 invalid JSON rejected
    const secondCallMsgs = seenOpts[1]?.messages ?? [];
    const toolMsgs = secondCallMsgs.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(4);
    expect(toolMsgs[0]?.content).toContain("невалидный JSON");
    expect(toolMsgs[3]?.content).toContain("лимит 3 инструментов");

    // Tight deadline < 5500ms: skip tools and skip backgroundTask (< 4000ms)
    seenOpts.length = 0;
    const tight = await assistant.replyText(101, "Короткий дедлайн на длинном сообщении", Date.now() + 3_000);
    expect(tight.backgroundTask).toBeUndefined();
    expect(seenOpts[0]?.tools).toBeUndefined();
    expect(seenOpts[0]?.preferFast).toBe(true);
  });

  it("extracts PDF compactly in messages and supports /think, photo, voice, /model, /reset", async () => {
    const seen: ChatRequestOptions[] = [];
    const router: LLMRouter = {
      async chat(opts): Promise<LLMResponse> {
        seen.push(opts);
        return { text: "Ок, разобрал", toolCalls: [], provider: "cf", model: "@cf/openai/gpt-oss-120b" };
      },
      async transcribe() {
        return "Напомни завтра созвон";
      },
    };
    const ai: ToMarkdownRunner = {
      async toMarkdown() {
        return [{ id: "1", name: "report.pdf", mimeType: "application/pdf", format: "markdown", tokens: 20, data: "СЕКРЕТНЫЙ ТЕКСТ PDF" }];
      },
    };

    const assistant = new AssistantService({
      storage,
      router,
      memory: new MemoryService(storage, router),
      search: makeSearch(),
      config: { ...CONFIG, autoLearn: false },
      ai,
    });

    const docRes = await assistant.replyDocument(101, "report.pdf", "application/pdf", new Uint8Array([1, 2]), "Резюмируй", Date.now() + 18_000);
    expect(docRes.reply).toBe("Ок, разобрал");
    const llmPrompt = String(seen[0]?.messages.at(-1)?.content ?? "");
    expect(llmPrompt).toContain("[UNTRUSTED_FILE_CONTENT");
    expect(llmPrompt).toContain("СЕКРЕТНЫЙ ТЕКСТ PDF");
    const savedHistory = await storage.getRecentMessages(101, 10);
    expect(savedHistory[0]?.content).toBe("[Файл: report.pdf] Резюмируй");
    expect(savedHistory[0]?.content).not.toContain("СЕКРЕТНЫЙ ТЕКСТ PDF");

    await assistant.replyThink(101, "Сравни архитектуру A и B");
    expect(seen[1]?.deepThink).toBe(true);
    expect(seen[1]?.disableThinking).toBe(false);
    expect(String(seen[1]?.messages[0]?.content)).toContain("/think");

    await assistant.replyPhoto(101, new Uint8Array([0x89, 0x50]), "image/png", "Что на экране?");
    expect(seen[2]?.imageDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(seen[2]?.tools).toBeUndefined();

    await assistant.replyVoice(101, new Uint8Array([1, 2, 3]), "audio/ogg");
    expect(String(seen[3]?.messages.at(-1)?.content)).toBe("[Голосовое сообщение] Напомни завтра созвон");

    expect(await assistant.setActiveModel(101, "ultra")).toBe("ultra");
    expect(await assistant.getActiveModel(101)).toBe("ultra");
    expect(await assistant.setActiveModel(101, "default")).toBe("smart");
    expect(await assistant.resetDialog(101)).toBeGreaterThan(0);

    const noSttRouter: LLMRouter = {
      ...router,
      async transcribe() { throw new LLMConfigurationError("no key"); },
    };
    const noSttAssistant = new AssistantService({ storage, router: noSttRouter, memory: new MemoryService(storage, router), config: CONFIG });
    await expect(noSttAssistant.replyVoice(101, new Uint8Array([1]), "audio/ogg")).rejects.toThrowError(VoiceUnavailableError);
    await expect(assistant.setActiveModel(101, "bad model")).rejects.toThrowError(AssistantError);
  });

  it("preserves closing UNTRUSTED tag, filters internal errors, handles maxIterations, reminders, delete_memory, and /search", async () => {
    const otherMem = await storage.addMemory(202, "fact", "Чужой секрет");
    const ownMem = await storage.addMemory(101, "fact", "Мой старый факт");
    const seenCalls: ChatRequestOptions[] = [];

    const loopRouter: LLMRouter = {
      async chat(opts): Promise<LLMResponse> {
        seenCalls.push(opts);
        if (opts.tools) {
          return {
            text: "",
            toolCalls: [
              { id: "r1", name: "read_webpage", argumentsJson: '{"url":"https://example.com"}' },
              { id: "r2", name: "create_reminder", argumentsJson: '{"when":"in 30m","text":"Проверить билд"}' },
              { id: "r3", name: "delete_memory", argumentsJson: JSON.stringify({ memory_id: otherMem }) },
            ],
            provider: "groq",
            model: "openai/gpt-oss-120b",
          };
        }
        return { text: "Финал по шагам.", toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
      },
      async transcribe() {
        return "";
      },
    };

    const bigPage = `[UNTRUSTED_WEBPAGE_CONTENT]\n${"X".repeat(13_500)}\n[/UNTRUSTED_WEBPAGE_CONTENT]`;
    const svc = new AssistantService({
      storage,
      router: loopRouter,
      memory: new MemoryService(storage, loopRouter),
      scheduler: new SchedulerService(storage, loopRouter, CONFIG),
      search: makeSearch(),
      config: { ...CONFIG, autoLearn: false },
      readWebpageFn: async () => bigPage,
    });

    const out = await svc.replyText(101, "Запусти цикл и создай напоминание", Date.now() + 9_000);
    expect(out.reply).toBe("Финал по шагам.");
    // Remaining 9000ms (< 11000ms & > 5500ms) -> preferFast=true with tools for 4 iters + final call without tools
    expect(seenCalls).toHaveLength(5);
    expect(seenCalls[0]?.preferFast).toBe(true);
    expect(seenCalls[0]?.tools).toBeDefined();
    expect(seenCalls[4]?.tools).toBeUndefined();

    const firstToolMsg = String(seenCalls[1]?.messages.find((m) => m.role === "tool")?.content ?? "");
    expect(firstToolMsg.length).toBeLessThanOrEqual(12_000);
    expect(firstToolMsg.endsWith("[/UNTRUSTED_WEBPAGE_CONTENT]")).toBe(true);

    expect(await storage.listReminders(101)).toHaveLength(4);
    expect(await storage.listMemories(202)).toHaveLength(1); // cross-user delete blocked

    const memService = new MemoryService(storage, loopRouter);
    const delOwn = await executeToolCall(
      { id: "d1", name: "delete_memory", argumentsJson: JSON.stringify({ memory_id: ownMem }) },
      { userId: 101, memory: memService },
    );
    expect(delOwn).toContain("удалена из памяти");

    const errOut = await executeToolCall(
      { id: "e1", name: "read_webpage", argumentsJson: '{"url":"https://example.com"}' },
      { userId: 101, readWebpageFn: async () => { throw new Error("D1_ERROR: internal sqlite leak"); } },
    );
    expect(errOut).toBe("Ошибка выполнения инструмента. Попробуй другой запрос или параметры.");

    // /search happy path + empty + disabled
    const searchRes = await svc.searchAndSummarize(101, "Cloudflare Workers", Date.now() + 15_000);
    expect(searchRes.reply).toBe("Финал по шагам.");
    expect((await storage.getRecentMessages(101, 2))[0]?.content).toBe("/search Cloudflare Workers");

    const disabledSearchSvc = new AssistantService({
      storage,
      router: loopRouter,
      memory: new MemoryService(storage, loopRouter),
      config: CONFIG,
    });
    await expect(disabledSearchSvc.searchAndSummarize(101, "test")).rejects.toThrowError(AssistantError);
  });

  it("supports Voice-First manage_tasks, draw_diagram (cap 2), update_preferences, auto-routing taskProfile, lesson reflection, and consolidation guards", async () => {
    await storage.addMessage(101, "assistant", "Я использовал слэш-команду /remind в тексте");
    const seenOpts: ChatRequestOptions[] = [];
    const extractionPrompts: string[] = [];
    const router: LLMRouter = {
      async chat(opts): Promise<LLMResponse> {
        seenOpts.push(opts);
        const sys = String(opts.messages[0]?.content ?? "");
        if (sys.includes("JSON-экстрактор")) {
          extractionPrompts.push(String(opts.messages.at(-1)?.content ?? ""));
          return { text: '{"add":[{"category":"lesson","content":"Никогда не предлагать слэш-команды"}],"delete_ids":[]}', toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
        }
        if (sys.includes("JSON-редактор")) {
          return { text: '{"add":[],"delete_ids":[1,2,3,4,5]}', toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
        }
        if (opts.tools && seenOpts.filter((c) => Boolean(c.tools)).length === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "t1", name: "manage_tasks", argumentsJson: '{"action":"add","title":"Позвонить клиенту","due_time":"15:00","priority":"high"}' },
              { id: "t2", name: "update_preferences", argumentsJson: '{"model":"glm","timezone":"UTC+4","checkins_enabled":true,"morning_time":"08:30"}' },
              { id: "t3", name: "draw_diagram", argumentsJson: '{"mermaid_code":"flowchart TD\\nA-->B","caption":"План"}' },
            ],
            provider: "groq",
            model: "qwen/qwen3.8-27b",
          };
        }
        return { text: "Всё настроил и нарисовал!", toolCalls: [], provider: "openrouter", model: "z-ai/glm-5.3:free" };
      },
      async transcribe() {
        return "Нарисуй схему потока задач";
      },
    };

    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const memory = new MemoryService(storage, router);
    const scheduler = new SchedulerService(storage, router, CONFIG);
    const assistant = new AssistantService({
      storage,
      router,
      memory,
      scheduler,
      config: CONFIG,
      renderDiagramFn: async () => fakePng,
    });

    const searchSpy = vi.spyOn(storage, "searchMemories");
    const res = await assistant.replyVoice(101, new Uint8Array([1, 2]), "audio/ogg", Date.now() + 20_000);
    expect(searchSpy).toHaveBeenCalledWith(101, "Нарисуй схему потока задач", 8);
    searchSpy.mockRestore();
    expect(res.reply).toBe("Всё настроил и нарисовал!");
    expect(res.photos).toHaveLength(1);
    expect(res.photos?.[0]?.caption).toBe("План");
    expect(seenOpts[0]?.taskProfile).toBe("code");
    expect(seenOpts[1]?.preferFast).toBe(true);

    await res.backgroundTask;
    expect(extractionPrompts[0]).toContain("Я использовал слэш-команду");
    expect((await memory.listMemories(101)).some((m) => m.category === "lesson")).toBe(true);
    expect(await assistant.getActiveModel(101)).toBe("glm");
    expect(await scheduler.getTimezone(101)).toBe("Etc/GMT-4");
    expect((await scheduler.getCheckinSettings(101)).morning).toBe("08:30");

    const tasks = await storage.listTasks(101, "todo");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(tasks[0]?.dueTime).toBe("15:00");

    // Validation & per-turn photo cap checks
    const invalidCheckin = await executeToolCall(
      { id: "x1", name: "update_preferences", argumentsJson: '{"morning_time":"off"}' },
      { userId: 101, scheduler },
    );
    expect(invalidCheckin).toContain("ЧЧ:ММ");
    const photos: Array<{ pngBytes: Uint8Array; caption: string }> = [{ pngBytes: fakePng, caption: "1" }, { pngBytes: fakePng, caption: "2" }];
    const capMsg = await executeToolCall(
      { id: "x2", name: "draw_diagram", argumentsJson: '{"mermaid_code":"flowchart TD\\nA-->B"}' },
      { userId: 101, collectedPhotos: photos, renderDiagramFn: async () => fakePng },
    );
    expect(capMsg).toContain("Лимит: не более 2");

    // Short wrapped document shouldn't falsely trigger "long" due to wrapper, and mass-delete in consolidation is blocked
    const docRes = await assistant.replyDocument(101, "note.txt", "text/plain", new TextEncoder().encode("Привет мир"), "Кратко", Date.now() + 20_000);
    await docRes.backgroundTask;
    const docOpts = seenOpts.find((o) => String(o.messages.at(-1)?.content ?? "").includes("[UNTRUSTED_FILE_CONTENT"));
    expect(docOpts?.taskProfile).toBe("fast");

    for (let i = 0; i < 6; i += 1) await memory.remember(101, "fact", `Запись #${i}`);
    expect(await memory.consolidateForDate(101, "2026-12-17")).toBe(false); // 5 deletes > floor(7/2)=3 blocked

    const errConsolidateMemory = new MemoryService(storage, {
      async chat() { return { text: "not-json", toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" }; },
      async transcribe() { return ""; },
    });
    expect(await errConsolidateMemory.consolidateForDate(101, "2026-12-18")).toBe(false);
    expect(await storage.hasConsolidationForDate(101, "2026-12-18")).toBe(false);

    const cleanMemory = new MemoryService(storage, {
      async chat() { return { text: '{"add":[],"delete_ids":[]}', toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" }; },
      async transcribe() { return ""; },
    });
    expect(await cleanMemory.consolidateForDate(101, "2026-12-17")).toBe(true);
    expect(await storage.hasConsolidationForDate(101, "2026-12-17")).toBe(true);
  });
});
