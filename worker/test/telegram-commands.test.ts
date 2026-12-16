import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config/env";
import type { ChatRequestOptions, LLMRouter } from "../src/llm/types";
import { AssistantService } from "../src/services/assistant";
import { MemoryService } from "../src/services/memory";
import { SchedulerService } from "../src/services/scheduler";
import { SearchService } from "../src/services/search";
import { D1Storage } from "../src/storage/d1";
import {
  TelegramClient,
  TelegramClientError,
  TelegramFileTooLargeError,
  type TelegramSender,
} from "../src/telegram/client";
import { dispatchCommand, parseCommand } from "../src/telegram/commands";
import { maskBotToken, splitMessage, toSafeUserError } from "../src/telegram/formatting";

const CONFIG: AppConfig = {
  telegramBotToken: "12345:SECRET_BOT_TOKEN",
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
};

describe("Stage 06a: formatting & TelegramClient", () => {
  it("splits long text cleanly into <= 4000 char chunks and masks bot tokens", () => {
    const long = `${"слово ".repeat(750)}\n\n${"абзац ".repeat(400)}`;
    const chunks = splitMessage(long, 4000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(4000);

    expect(maskBotToken("GET https://api.telegram.org/bot12345:SECRET_TOKEN/getFile failed")).toBe(
      "GET https://api.telegram.org/bot[REDACTED]/getFile failed",
    );

    expect(toSafeUserError(new SyntaxError("Unexpected token '<'"), "fallback")).toBe("fallback");
    expect(toSafeUserError(new DOMException("aborted", "TimeoutError"), "fallback")).toBe("fallback");
    expect(toSafeUserError(new Error("no such table: memories"), "fallback")).toBe("fallback");
    expect(toSafeUserError(new Error("Invalid ISO timestamp: bad"), "fallback")).toBe("fallback");
    expect(toSafeUserError(new Error("Неверный /bot123:TOK параметр"), "fallback")).toBe("Неверный /bot[REDACTED] параметр");
  });

  it("falls back from Markdown to plain text on HTTP 400 and masks tokens on fetch failures", async () => {
    const payloads: Array<{ parse_mode?: string; text: string }> = [];
    const fetchMock = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { parse_mode?: string; text: string };
      payloads.push(body);
      if (body.parse_mode === "Markdown") {
        return new Response(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const client = new TelegramClient(CONFIG.telegramBotToken, fetchMock);
    await client.sendMessageSafe(101, "Broken _markdown");
    expect(payloads).toHaveLength(2);
    expect(payloads[0]?.parse_mode).toBe("Markdown");
    expect(payloads[1]?.parse_mode).toBeUndefined();

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failingClient = new TelegramClient(CONFIG.telegramBotToken, (async () => {
      throw new TypeError("fetch failed: https://api.telegram.org/bot12345:SECRET_BOT_TOKEN/sendMessage");
    }) as typeof fetch);

    await expect(failingClient.sendMessageSafe(101, "hi")).rejects.toSatisfy(
      (err: unknown) => err instanceof TelegramClientError && !err.message.includes("SECRET_BOT_TOKEN"),
    );
    expect(errSpy).toHaveBeenCalled();
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain("SECRET_BOT_TOKEN");
    expect(JSON.stringify(errSpy.mock.calls)).toContain("/bot[REDACTED]/sendMessage");
    errSpy.mockRestore();
  });

  it("enforces declared, metadata, and streaming file size limits", async () => {
    const getFileSpy = vi.fn();
    const guardClient = new TelegramClient(CONFIG.telegramBotToken, getFileSpy as typeof fetch);
    await expect(guardClient.downloadFileLimited("f1", 6_000_000, 5_000_000)).rejects.toThrowError(
      TelegramFileTooLargeError,
    );
    expect(getFileSpy).not.toHaveBeenCalled();

    const streamClient = new TelegramClient(CONFIG.telegramBotToken, (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "docs/a.txt", file_size: 100 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(new Uint8Array(200), { status: 200 });
    }) as typeof fetch);
    await expect(streamClient.downloadFileLimited("f2", 100, 150)).rejects.toSatisfy(
      (err: unknown) => err instanceof TelegramFileTooLargeError && !err.message.includes("0 МБ") && err.message.includes("КБ"),
    );

    const traversalClient = new TelegramClient(CONFIG.telegramBotToken, (async () =>
      new Response(JSON.stringify({ ok: true, result: { file_path: "../etc/passwd", file_size: 10 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch);
    await expect(traversalClient.downloadFileLimited("f_trav", 10, 100)).rejects.toThrowError(TelegramClientError);

    const nullJsonClient = new TelegramClient(CONFIG.telegramBotToken, (async () =>
      new Response("null", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch);
    await expect(nullJsonClient.downloadFileLimited("f_null", 10, 100)).rejects.toThrowError(TelegramClientError);

    const okClient = new TelegramClient(CONFIG.telegramBotToken, (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "docs/ok.txt", file_size: 5 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200 });
    }) as typeof fetch);
    const bytes = await okClient.downloadFileLimited("f3", 5, 100);
    expect(bytes).toHaveLength(5);
  });
});

describe("Stage 06a: commands & schedulerCommands", () => {
  let storage: D1Storage;

  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM messages"),
      env.DB.prepare("DELETE FROM memories"),
      env.DB.prepare("DELETE FROM settings"),
      env.DB.prepare("DELETE FROM reminders"),
    ]);
    storage = new D1Storage(env.DB);
  });

  it("parses @botname commands and dispatches all core, think, search, and scheduler commands", async () => {
    expect(parseCommand("/remind@my_helper_bot 15m | тест")).toEqual({ name: "remind", args: "15m | тест" });
    expect(parseCommand("обычный текст")).toBeNull();

    const sent: string[] = [];
    const telegram: TelegramSender = {
      async sendMessageSafe(_chatId, text) { sent.push(text); },
      async sendChatAction() {},
    };
    const seenOpts: ChatRequestOptions[] = [];
    const router: LLMRouter = {
      async chat(opts) {
        seenOpts.push(opts);
        if (opts.disableThinking === true) {
          return { text: '{"add":[],"delete_ids":[]}', toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
        }
        return { text: "Ответ ИИ", toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
      },
      async transcribe() { return ""; },
    };
    const searchFetch = (async () =>
      new Response(JSON.stringify({ query: { search: [{ title: "CF", snippet: "Edge" }] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const memory = new MemoryService(storage, router);
    const scheduler = new SchedulerService(storage, router, CONFIG);
    const assistant = new AssistantService({
      storage, router, memory, scheduler, search: new SearchService("", searchFetch), config: CONFIG,
    });
    const deps = { telegram, assistant, memory, scheduler };

    const deadline = Date.now() + 20_000;
    const thinkRes = await dispatchCommand(101, 101, "/think Разбери стратегию", deps, deadline);
    expect(thinkRes.handled).toBe(true);
    expect(thinkRes.backgroundTask).toBeDefined();
    await thinkRes.backgroundTask;
    expect(seenOpts[0]?.deepThink).toBe(true);
    expect(seenOpts[0]?.deadlineMs).toBe(deadline);

    const searchRes = await dispatchCommand(101, 101, "/search Cloudflare", deps, deadline);
    expect(searchRes.handled).toBe(true);
    await searchRes.backgroundTask;

    for (const cmd of [
      "/start",
      "/help",
      "/remember rule: Пиши кратко",
      "/memory",
      "/forget 1",
      "/model",
      "/model ultra",
      "/tz UTC+3",
      "/digest 08:30",
      "/remind@bot 15m | Проверить",
      "/reminders",
      "/delremind 1",
      "/delremind 0",
      "/forget abc",
      "/forget all",
      "/reset",
    ]) {
      expect((await dispatchCommand(101, 101, cmd, deps, deadline)).handled).toBe(true);
    }

    expect((await dispatchCommand(101, 101, "привет", deps)).handled).toBe(false);
    expect(sent.join("\n")).toContain("Доступные команды:");
    expect(sent.join("\n")).toContain("Активная модель переключена на `ultra`");
    expect(sent.join("\n")).toContain("Напоминание `#1` удалено");
  });
});
