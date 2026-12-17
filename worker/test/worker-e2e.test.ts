import {
  applyD1Migrations,
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAppConfig, type RuntimeEnv } from "../src/config/env";
import worker from "../src/index";
import { CloudflareLLMRouter } from "../src/llm/router";
import { SearchService } from "../src/services/search";
import { D1Storage } from "../src/storage/d1";
import { TelegramClient } from "../src/telegram/client";

const SECRET = "hook_secret_123";
const TEST_ENV: Env & RuntimeEnv = {
  ...env,
  TELEGRAM_BOT_TOKEN: "12345:SECRET_TOKEN",
  WEBHOOK_SECRET: SECRET,
  ALLOWED_USER_IDS: "101",
  GROQ_API_KEY: "gsk_test_only",
};

function webhookReq(body: string, opts?: { method?: string; secret?: string | null; path?: string }): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts?.secret !== null) headers["X-Telegram-Bot-Api-Secret-Token"] = opts?.secret ?? SECRET;
  return new Request(`https://bot.example.com${opts?.path ?? "/webhook"}`, {
    method: opts?.method ?? "POST",
    headers,
    body: opts?.method === "GET" ? undefined : body,
  });
}

describe("Stage 06b: Worker E2E", () => {
  let storage: D1Storage;

  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM messages"),
      env.DB.prepare("DELETE FROM memories"),
      env.DB.prepare("DELETE FROM settings"),
      env.DB.prepare("DELETE FROM reminders"),
      env.DB.prepare("DELETE FROM digest_log"),
      env.DB.prepare("DELETE FROM processed_updates"),
      env.DB.prepare("DELETE FROM tasks"),
      env.DB.prepare("DELETE FROM checkin_log"),
      env.DB.prepare("DELETE FROM consolidation_log"),
      env.DB.prepare("DELETE FROM habit_logs"),
      env.DB.prepare("DELETE FROM habits"),
    ]);
    storage = new D1Storage(env.DB);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles health check, auth/method/JSON errors, and ignores unauthorized/group updates", async () => {
    const ctx = createExecutionContext();
    expect((await worker.fetch(new Request("https://bot.example.com/health"), TEST_ENV, ctx)).status).toBe(200);
    const appRes = await worker.fetch(new Request("https://bot.example.com/app"), TEST_ENV, ctx);
    expect(appRes.status).toBe(200);
    expect(appRes.headers.get("Content-Type")).toContain("text/html");
    expect(appRes.headers.get("Cache-Control")).toBe("no-store");
    expect(appRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(appRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors");
    const appHtml = await appRes.text();
    expect(appHtml).toContain("https://telegram.org/js/telegram-web-app.js");
    expect(appHtml).toContain("Итоги года");
    expect(appHtml).toContain("Ежедневные");
    expect(appHtml).toContain("На сегодня");
    expect(appHtml).not.toContain("Фокус:");
    expect(appHtml).not.toContain("Привычки");
    expect(appHtml).not.toContain("innerHTML");
    expect((await worker.fetch(new Request("https://bot.example.com/app", { method: "POST" }), TEST_ENV, ctx)).status).toBe(405);
    expect((await worker.fetch(new Request("https://bot.example.com/api/dashboard"), TEST_ENV, ctx)).status).toBe(401);
    expect((await worker.fetch(webhookReq("", { method: "GET" }), TEST_ENV, ctx)).status).toBe(405);
    expect((await worker.fetch(webhookReq("{}", { secret: "wrong" }), TEST_ENV, ctx)).status).toBe(401);
    expect((await worker.fetch(webhookReq("{bad-json"), TEST_ENV, ctx)).status).toBe(400);
    expect((await worker.fetch(new Request("https://bot.example.com/unknown"), TEST_ENV, ctx)).status).toBe(404);

    // Group & stranger -> 200 OK with zero D1 writes
    const groupRes = await worker.fetch(
      webhookReq(JSON.stringify({ update_id: 500, message: { chat: { id: -99, type: "group" }, from: { id: 101 }, text: "hi" } })),
      TEST_ENV,
      ctx,
    );
    const strangerRes = await worker.fetch(
      webhookReq(JSON.stringify({ update_id: 501, message: { chat: { id: 999, type: "private" }, from: { id: 999 }, text: "hi" } })),
      TEST_ENV,
      ctx,
    );
    expect(groupRes.status).toBe(200);
    expect(strangerRes.status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(await storage.claimUpdate(500)).toBe(true); // confirms nothing was written to processed_updates
    expect(await storage.getRecentMessages(101, 10)).toEqual([]);
  });

  it("processes authorized message end-to-end, dedups duplicate update_id, and runs backgroundTask", async () => {
    const sentMessages: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("api.groq.com/openai/v1/chat/completions")) {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string; content: string }> };
        const sys = reqBody.messages[0]?.content ?? "";
        if (sys.includes("JSON-экстрактор")) {
          return Response.json({
            choices: [{ message: { content: '{"add":[{"category":"fact","content":"Живёт в Казани"}],"delete_ids":[]}' } }],
          });
        }
        return Response.json({ choices: [{ message: { content: "Привет! Чем помочь?" } }] });
      }
      if (url.includes("api.telegram.org/bot") && url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
        sentMessages.push(body.text);
        return Response.json({ ok: true });
      }
      if (url.includes("api.telegram.org/bot") && url.endsWith("/sendChatAction")) {
        return Response.json({ ok: true });
      }
      return new Response("Not Found", { status: 404 });
    });

    const payload = JSON.stringify({
      update_id: 700,
      message: { chat: { id: 101, type: "private" }, from: { id: 101 }, text: "Я живу в Казани, запомни это." },
    });
    const ctx1 = createExecutionContext();
    const res1 = await worker.fetch(webhookReq(payload), TEST_ENV, ctx1);
    expect(res1.status).toBe(200);
    await waitOnExecutionContext(ctx1);

    expect(sentMessages).toEqual(["Привет! Чем помочь?"]);
    expect((await storage.getRecentMessages(101, 10)).map((m) => m.content)).toEqual([
      "Я живу в Казани, запомни это.",
      "Привет! Чем помочь?",
    ]);
    expect((await storage.listMemories(101)).map((m) => m.content)).toContain("Живёт в Казани");

    // Duplicate update_id -> immediate 200 duplicate without extra LLM or Telegram calls
    const ctx2 = createExecutionContext();
    const res2 = await worker.fetch(webhookReq(payload), TEST_ENV, ctx2);
    expect(await res2.json()).toEqual({ ok: true, duplicate: true });
    await waitOnExecutionContext(ctx2);
    expect(sentMessages).toHaveLength(1);
  });

  it("handles document uploads compactly in D1 and delivers due reminders via scheduled()", async () => {
    const sentMessages: string[] = [];
    const seenPrompts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/getFile")) {
        return Response.json({ ok: true, result: { file_path: "docs/notes.txt", file_size: 24 } });
      }
      if (url.includes("/file/bot") && url.endsWith("/docs/notes.txt")) {
        return new Response("Worker budget: 10ms CPU.", { status: 200 });
      }
      if (url.includes("api.groq.com")) {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
        if ((reqBody.messages[0]?.content ?? "").includes("JSON-экстрактор")) {
          return Response.json({ choices: [{ message: { content: '{"add":[],"delete_ids":[]}' } }] });
        }
        seenPrompts.push(reqBody.messages.at(-1)?.content ?? "");
        return Response.json({ choices: [{ message: { content: "Лимит CPU — 10 мс." } }] });
      }
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
        sentMessages.push(body.text);
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    });

    const ctx = createExecutionContext();
    await worker.fetch(
      webhookReq(JSON.stringify({
        update_id: 701,
        message: {
          chat: { id: 101, type: "private" },
          from: { id: 101 },
          caption: "Сколько CPU?",
          document: { file_id: "doc1", file_name: "notes.txt", mime_type: "text/plain", file_size: 24 },
        },
      })),
      TEST_ENV,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(seenPrompts[0]).toContain('[UNTRUSTED_FILE_CONTENT name="notes.txt"]');
    expect((await storage.getRecentMessages(101, 5))[0]?.content).toBe("[Файл: notes.txt] Сколько CPU?");

    // Scheduled cron delivers due reminder and prunes old processed_updates (> 7 days)
    await storage.setSetting(101, "digest_enabled", "0");
    await storage.addReminder(101, "Позвонить", "2020-01-01T09:00:00Z", null);
    await storage.claimUpdate(1, "2020-01-01T00:00:00Z");

    await worker.scheduled(createScheduledController({ cron: "*/5 * * * *" }), TEST_ENV, ctx);
    expect(sentMessages).toContain("⏰ Напоминание: Позвонить");
    expect(await storage.claimUpdate(1)).toBe(true); // pruned old update
  });

  it("handles voice, photo, and rejects oversized voice files cleanly", async () => {
    const sentMessages: string[] = [];
    let sendPhotoCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/getFile")) {
        return Response.json({ ok: true, result: { file_path: "media/item.bin", file_size: 4 } });
      }
      if (url.includes("/file/bot")) {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
      }
      if (url.includes("api.groq.com/openai/v1/audio/transcriptions")) {
        return Response.json({ text: "Нарисуй схему потока" });
      }
      if (url.includes("kroki.io/mermaid/png")) {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]), { status: 200 });
      }
      if (url.includes("api.groq.com/openai/v1/chat/completions")) {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string; content: string }> };
        if (String(reqBody.messages[0]?.content ?? "").includes("JSON-экстрактор")) {
          return Response.json({ choices: [{ message: { content: '{"add":[],"delete_ids":[]}' } }] });
        }
        const hasToolMsg = reqBody.messages.some((m) => m.role === "tool");
        if (!hasToolMsg && String(reqBody.messages.at(-1)?.content ?? "").includes("Нарисуй схему")) {
          return Response.json({
            choices: [{
              message: {
                content: "",
                tool_calls: [{ id: "d1", type: "function", function: { name: "draw_diagram", arguments: '{"mermaid_code":"flowchart TD\\nA-->B","caption":"Готово"}' } }],
              },
            }],
          });
        }
        return Response.json({ choices: [{ message: { content: "Ответ на медиа" } }] });
      }
      if (url.endsWith("/sendPhoto")) {
        sendPhotoCalls += 1;
        return Response.json({ ok: true });
      }
      if (url.endsWith("/sendMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
        sentMessages.push(body.text);
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    });

    const ctx = createExecutionContext();
    await worker.fetch(
      webhookReq(JSON.stringify({
        update_id: 702,
        message: {
          chat: { id: 101, type: "private" },
          from: { id: 101 },
          video_note: { file_id: "vn_ok", file_size: 4 },
        },
      })),
      TEST_ENV,
      ctx,
    );
    await worker.fetch(
      webhookReq(JSON.stringify({
        update_id: 703,
        message: {
          chat: { id: 101, type: "private" },
          from: { id: 101 },
          photo: [{ file_id: "p_small", file_size: 4 }, { file_id: "p_huge", file_size: 9_000_000 }],
          caption: "Что на фото?",
        },
      })),
      TEST_ENV,
      ctx,
    );
    await worker.fetch(
      webhookReq(JSON.stringify({
        update_id: 704,
        message: {
          chat: { id: 101, type: "private" },
          from: { id: 101 },
          voice: { file_id: "v_big", file_size: 20_000_000, mime_type: "audio/ogg" },
        },
      })),
      TEST_ENV,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(sentMessages.filter((m) => m === "Ответ на медиа")).toHaveLength(2);
    expect(sendPhotoCalls).toBe(1);
    expect(sentMessages.some((m) => m.includes("превышает лимит"))).toBe(true);
  });

  it("never binds `this` to class instances when invoking strict native-like fetch", async () => {
    const strictFetch = (async function (this: unknown, input: RequestInfo | URL): Promise<Response> {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("api.groq.com")) {
        return Response.json({ choices: [{ message: { content: "ok-llm" } }] });
      }
      if (url.includes("wikipedia.org")) {
        return Response.json({ query: { search: [{ title: "Test", snippet: "Body" }] } });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const tg = new TelegramClient("123:ABC", strictFetch);
    await expect(tg.sendMessageSafe(101, "hi")).resolves.toBeUndefined();

    const router = new CloudflareLLMRouter(loadAppConfig(TEST_ENV), undefined, strictFetch);
    const llmOut = await router.chat({ messages: [{ role: "user", content: "hi" }], modelOverride: "gpt120" });
    expect(llmOut.text).toBe("ok-llm");

    const search = new SearchService("", strictFetch);
    expect(await search.search("test")).toHaveLength(1);
  });
});
