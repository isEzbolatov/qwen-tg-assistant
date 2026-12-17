import { applyD1Migrations, createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAppConfig, type RuntimeEnv } from "../src/config/env";
import worker from "../src/index";
import type { LLMRouter } from "../src/llm/types";
import { SchedulerService } from "../src/services/scheduler";
import { D1Storage } from "../src/storage/d1";
import { handleAuthorizedCallback } from "../src/telegram/callbackHandlers";
import { TelegramClient, type TelegramSender } from "../src/telegram/client";
import { buildPlanCard, formatPlanMessageText, isPlanCardMessage } from "../src/telegram/keyboards";

const SECRET = "hook_secret_123";
const TEST_ENV: Env & RuntimeEnv = {
  ...env,
  TELEGRAM_BOT_TOKEN: "12345:SECRET_TOKEN",
  WEBHOOK_SECRET: SECRET,
  ALLOWED_USER_IDS: "101",
  GROQ_API_KEY: "gsk_test_only",
};

function makeFakeLlm(): LLMRouter {
  return {
    async chat() {
      return { text: "Доброе утро! План на день.", toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
    },
    async transcribe() {
      return "";
    },
  };
}

function webhookPost(body: unknown): Request {
  return new Request("https://bot.example.com/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": SECRET },
    body: JSON.stringify(body),
  });
}

describe("Stage 02: Bot API 9.4 inline keyboards & callbacks", () => {
  let storage: D1Storage;

  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM tasks"),
      env.DB.prepare("DELETE FROM checkin_log"),
      env.DB.prepare("DELETE FROM digest_log"),
      env.DB.prepare("DELETE FROM processed_updates"),
      env.DB.prepare("DELETE FROM settings"),
      env.DB.prepare("DELETE FROM reminders"),
      env.DB.prepare("DELETE FROM habit_logs"),
      env.DB.prepare("DELETE FROM habits"),
    ]);
    storage = new D1Storage(env.DB);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("validates APP_BASE_URL and builds Bot API 9.4 colored keyboards", () => {
    const cfg = loadAppConfig({ ...TEST_ENV, APP_BASE_URL: "https://bot.example.com/" });
    expect(cfg.appBaseUrl).toBe("https://bot.example.com");
    expect(loadAppConfig({ ...TEST_ENV, APP_BASE_URL: "   " }).appBaseUrl).toBe("");
    expect(() => loadAppConfig({ ...TEST_ENV, APP_BASE_URL: "http://insecure.com" })).toThrow(/APP_BASE_URL/);

    const card = buildPlanCard(
      {
        todayDate: "2026-12-17",
        overdueCount: 2,
        tasks: Array.from({ length: 7 }, (_, i) => ({
          id: i + 1,
          userId: 101,
          title: `Очень длинная задача номер ${i + 1} для проверки обрезки`,
          dueDate: "2026-12-17",
          dueTime: i === 0 ? "09:30" : null,
          priority: "normal",
          status: i === 0 ? "done" : "todo",
          remindedAt: null,
          completedDate: i === 0 ? "2026-12-17" : null,
          createdAt: "t",
        })),
      },
      "https://bot.example.com",
    );

    // 6 tasks + 1 rollover + 1 footer = 8 rows
    expect(card.inline_keyboard).toHaveLength(8);
    expect(card.inline_keyboard[0]?.[0]).toMatchObject({
      callback_data: "t:tog:1",
      style: "success",
    });
    expect(card.inline_keyboard[0]?.[0]?.text.length).toBeLessThanOrEqual(38);
    expect(card.inline_keyboard[1]?.[0]?.style).toBeUndefined();
    expect(card.inline_keyboard[6]?.[0]).toEqual({
      text: "📅 Перенести со вчера (2)",
      callback_data: "t:roll",
    });
    expect(card.inline_keyboard[7]?.[0]).toEqual({
      text: "📋 Открыть дашборд",
      web_app: { url: "https://bot.example.com/app" },
      style: "primary",
    });
  });

  it("TelegramClient attaches reply_markup only to last chunk and ignores message-not-modified", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      calls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      if (method === "editMessageReplyMarkup") {
        return new Response(JSON.stringify({ ok: false, description: "Bad Request: message is not modified" }), { status: 400 });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const client = new TelegramClient("123:ABC", fetchFn);
    const markup = buildPlanCard({ todayDate: "2026-12-17", overdueCount: 0, tasks: [] }, "");
    await client.sendMessageSafe(101, `${"слово ".repeat(750)}\n\n${"хвост ".repeat(50)}`, markup);
    const sends = calls.filter((c) => c.method === "sendMessage");
    expect(sends.length).toBeGreaterThan(1);
    expect(sends[0]?.body.reply_markup).toBeUndefined();
    expect(sends.at(-1)?.body.reply_markup).toEqual(markup);

    await expect(client.editMessageReplyMarkup(101, 55, markup)).resolves.toBeUndefined();
    await expect(client.answerCallbackQuery("cb1", "Ок")).resolves.toBeUndefined();
  });

  it("handles callbacks in-place: preserves LLM check-in text via editMessageReplyMarkup and edits /tasks card via editMessageText", async () => {
    const cfg = loadAppConfig(TEST_ENV);
    const scheduler = new SchedulerService(storage, makeFakeLlm(), cfg);
    const todayDate = await scheduler.getTodayLocalDate(101);
    const tToday = await storage.addTask(101, "Созвон", { dueDate: todayDate, dueTime: "11:00" });
    await storage.addTask(101, "Вчерашнее", { dueDate: "2020-01-01" });

    const ops: Array<{ op: string; text?: string; markupRows?: number; toast?: string }> = [];
    const sender: TelegramSender = {
      async sendMessageSafe() {},
      async sendPhoto() {},
      async sendChatAction() {},
      async editMessageText(_c, _m, text, rm) {
        ops.push({ op: "editText", text, markupRows: rm?.inline_keyboard.length });
      },
      async editMessageReplyMarkup(_c, _m, rm) {
        ops.push({ op: "editMarkup", markupRows: rm.inline_keyboard.length });
      },
      async answerCallbackQuery(_id, text) {
        ops.push({ op: "answer", toast: text });
      },
    };
    const deps = { telegram: sender, storage, scheduler, appBaseUrl: cfg.appBaseUrl };

    // 1. Callback on LLM check-in message must ONLY call editMessageReplyMarkup
    await handleAuthorizedCallback(
      { id: "cb1", message: { message_id: 10, chat: { id: 101, type: "private" }, text: "Доброе утро! Начни с созвона." }, data: `t:tog:${tToday}` },
      101,
      deps,
    );
    expect(ops).toEqual([
      { op: "editMarkup", markupRows: 3 },
      { op: "answer", toast: "Отмечено выполненным ✅" },
    ]);

    // 2. Callback on /tasks card calls editMessageText with updated plan text
    ops.length = 0;
    const snap = await storage.getTodayTasksSnapshot(101, todayDate);
    expect(isPlanCardMessage(formatPlanMessageText(snap))).toBe(true);
    await handleAuthorizedCallback(
      { id: "cb2", message: { message_id: 11, chat: { id: 101, type: "private" }, text: `📌 План на сегодня (${todayDate})` }, data: "t:roll" },
      101,
      deps,
    );
    expect(ops[0]?.op).toBe("editText");
    expect(ops[0]?.text).toContain("Вчерашнее");
    expect(ops[1]).toEqual({ op: "answer", toast: "Перенесено задач: 1" });

    // 3. Invalid callback_data still clears mobile spinner
    ops.length = 0;
    await handleAuthorizedCallback(
      { id: "cb3", message: { message_id: 11, chat: { id: 101, type: "private" }, text: "x" }, data: "bad:data" },
      101,
      deps,
    );
    expect(ops).toEqual([{ op: "answer", toast: "Кнопка устарела" }]);
  });

  it("authorizes webhook callback_query and attaches web_app keyboard to scheduled check-ins", async () => {
    const todayLocal = await new SchedulerService(storage, makeFakeLlm(), loadAppConfig(TEST_ENV)).getTodayLocalDate(101);
    const taskId = await storage.addTask(101, "Питч", { dueDate: todayLocal });

    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("api.groq.com")) {
        return Response.json({ choices: [{ message: { content: "Утренний обзор готов!" } }] });
      }
      if (url.includes("api.telegram.org/bot")) {
        const method = url.split("/").pop() ?? "";
        tgCalls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return Response.json({ ok: true });
      }
      return new Response("Not Found", { status: 404 });
    });

    const ctx = createExecutionContext();
    // Stranger callback is ignored with zero DB change
    await worker.fetch(
      webhookPost({
        update_id: 901,
        callback_query: { id: "s1", from: { id: 999 }, message: { message_id: 5, chat: { id: 999, type: "private" }, text: "hi" }, data: `t:tog:${taskId}` },
      }),
      TEST_ENV,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect((await storage.listTasks(101, "todo")).map((t) => t.id)).toEqual([taskId]);

    // Authorized callback toggles task and edits markup + answers query
    const ctx2 = createExecutionContext();
    await worker.fetch(
      webhookPost({
        update_id: 902,
        callback_query: { id: "a1", from: { id: 101 }, message: { message_id: 5, chat: { id: 101, type: "private" }, text: "Утро" }, data: `t:tog:${taskId}` },
      }),
      TEST_ENV,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect((await storage.listTasks(101, "done")).map((t) => t.id)).toEqual([taskId]);
    expect(tgCalls.some((c) => c.method === "editMessageReplyMarkup")).toBe(true);
    expect(tgCalls.some((c) => c.method === "answerCallbackQuery")).toBe(true);

    // Scheduled check-in attaches inline keyboard with web_app button
    await storage.setSetting(101, "checkin_morning", "00:00");
    await storage.setSetting(101, "checkin_midday", "23:58");
    await storage.setSetting(101, "checkin_evening", "23:59");
    tgCalls.length = 0;
    await worker.scheduled(createScheduledController({ cron: "*/5 * * * *" }), TEST_ENV, ctx2);
    const checkinSend = tgCalls.find((c) => c.method === "sendMessage");
    const rm = checkinSend?.body.reply_markup as { inline_keyboard: Array<Array<{ web_app?: { url: string } }>> } | undefined;
    expect(rm?.inline_keyboard.flat().some((b) => b.web_app?.url === `${env.APP_BASE_URL}/app`)).toBe(true);
  });
});
