import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config/env";
import type { LLMRouter } from "../src/llm/types";
import {
  advanceDailyRun,
  formatLocalDateTime,
  nextDigestUtc,
  parseDigestTime,
  parseReminderWhen,
  parseTimezoneExpr,
  splitRemindArgs,
} from "../src/services/scheduleParse";
import { SchedulerService } from "../src/services/scheduler";
import { MemoryService } from "../src/services/memory";
import { D1Storage } from "../src/storage/d1";

const BASE_CONFIG: AppConfig = {
  telegramBotToken: "123:ABC",
  webhookSecret: "sec",
  allowedUserIds: new Set([101]),
  groqApiKey: "",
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

function makeLlm(reply: string | Error): LLMRouter {
  return {
    async chat() {
      if (reply instanceof Error) throw reply;
      return { text: reply, toolCalls: [], provider: "groq", model: "openai/gpt-oss-120b" };
    },
    async transcribe() {
      return "";
    },
  };
}

describe("Stage 04: scheduleParse", () => {
  it("validates calendars strictly and formats midnight as 00:00 without 24:00", () => {
    const now = new Date("2026-01-10T10:00:00Z");
    expect(() => parseReminderWhen("2026-02-30 10:00", "Europe/Moscow", now)).toThrow();
    expect(() => parseReminderWhen("2026-04-31 09:00", "UTC", now)).toThrow();
    expect(() => parseReminderWhen("2026-01-01 09:00", "UTC", now)).toThrow();
    expect(() => parseReminderWhen("in 400 days", "UTC", now)).toThrow();

    expect(formatLocalDateTime("2026-12-20T00:00:00Z", "UTC")).toBe("2026-12-20 00:00");
    expect(formatLocalDateTime("2026-12-19T21:00:00Z", "Europe/Moscow")).toBe("2026-12-20 00:00");
  });

  it("handles MSK, Etc/GMT inverted offsets, and America/New_York DST transitions", () => {
    expect(parseTimezoneExpr("мск")).toBe("Europe/Moscow");
    expect(parseTimezoneExpr("UTC+3")).toBe("Etc/GMT-3");
    expect(parseTimezoneExpr("GMT-5")).toBe("Etc/GMT+5");
    expect(() => parseTimezoneExpr("Mars/Olympus")).toThrow();

    // Spring Forward in America/New_York happens 2026-03-08 02:00 EST -> 03:00 EDT (-4h).
    const beforeDst = new Date("2026-03-07T14:00:00Z"); // 09:00 EST on 2026-03-07
    const parsed = parseReminderWhen("2026-03-08 03:30", "America/New_York", beforeDst);
    expect(parsed.runAtUtc.toISOString()).toBe("2026-03-08T07:30:00.000Z");

    const nextDaily = advanceDailyRun(beforeDst, "America/New_York", new Date("2026-03-07T14:05:00Z"));
    expect(nextDaily.toISOString()).toBe("2026-03-08T13:00:00.000Z"); // 09:00 EDT
    expect(formatLocalDateTime(nextDaily, "America/New_York")).toBe("2026-03-08 09:00");
  });

  it("splits Cyrillic and Latin /remind expressions and computes digest schedule", () => {
    expect(splitRemindArgs("15м Позвонить маме")).toEqual({ whenExpr: "15м", text: "Позвонить маме" });
    expect(splitRemindArgs("через 30 мин Купить хлеб")).toEqual({ whenExpr: "через 30 мин", text: "Купить хлеб" });
    expect(splitRemindArgs("daily 09:00 | Зарядка")).toEqual({ whenExpr: "daily 09:00", text: "Зарядка" });
    expect(parseDigestTime("08:30")).toEqual({ enabled: true, timeHhmm: "08:30" });
    expect(parseDigestTime("выкл")).toEqual({ enabled: false, timeHhmm: null });

    const digestUtc = nextDigestUtc("Europe/Moscow", "09:00", new Date("2026-12-20T05:00:00Z"), true);
    expect(digestUtc.toISOString()).toBe("2026-12-21T06:00:00.000Z");
  });
});

describe("Stage 04: SchedulerService", () => {
  let storage: D1Storage;

  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings"),
      env.DB.prepare("DELETE FROM reminders"),
      env.DB.prepare("DELETE FROM digest_log"),
      env.DB.prepare("DELETE FROM processed_updates"),
      env.DB.prepare("DELETE FROM tasks"),
      env.DB.prepare("DELETE FROM checkin_log"),
      env.DB.prepare("DELETE FROM consolidation_log"),
      env.DB.prepare("DELETE FROM memories"),
    ]);
    storage = new D1Storage(env.DB);
  });

  it("delivers due reminders, advances daily schedules, and retries failed deliveries", async () => {
    const scheduler = new SchedulerService(storage, makeLlm("Доброе утро!"), BASE_CONFIG);
    await scheduler.setTimezone(101, "UTC+3");
    await scheduler.setDigestSettings(101, "off");

    const t0 = new Date("2026-12-20T05:50:00Z"); // 08:50 UTC+3
    const oneShot = await scheduler.scheduleReminderFromCommand(101, "in 5m | Выпить воды", t0);
    await scheduler.scheduleReminderFromCommand(101, "daily 09:00 | Зарядка", t0);

    let failOnce = true;
    const delivered: Array<{ userId: number; text: string }> = [];
    const notifier = async (userId: number, text: string) => {
      if (failOnce && text.includes("Выпить воды")) {
        failOnce = false;
        throw new Error("Telegram 500");
      }
      delivered.push({ userId, text });
    };

    const tick1 = new Date("2026-12-20T06:05:00Z"); // 09:05 UTC+3: both due, oneShot fails delivery
    expect(await scheduler.runDueJobs(notifier, tick1)).toBe(1);
    expect(delivered.map((d) => d.text)).toEqual(["⏰ Напоминание: Зарядка"]);

    // Second tick retries failed one-shot; daily already moved to 2026-12-21T06:00Z
    const tick2 = new Date("2026-12-20T06:10:00Z");
    expect(await scheduler.runDueJobs(notifier, tick2)).toBe(1);
    expect(delivered.map((d) => d.text)).toEqual([
      "⏰ Напоминание: Зарядка",
      "⏰ Напоминание: Выпить воды",
    ]);

    const active = await scheduler.listReminders(101);
    expect(active).toHaveLength(1);
    expect(active[0]?.runAtUtc).toBe("2026-12-21T06:00:00.000Z");
    expect(await scheduler.deleteReminder(999, active[0]!.id)).toBe(false);
    expect(await scheduler.deleteReminder(101, oneShot.id)).toBe(true);
  });

  it("sends morning digest once per localDate with LLM fallback and prunes old processed_updates", async () => {
    const scheduler = new SchedulerService(storage, makeLlm(new Error("LLM down")), BASE_CONFIG);
    await storage.claimUpdate(1, "2026-12-01T00:00:00Z");
    await storage.claimUpdate(2, "2026-12-19T00:00:00Z");

    const sent: string[] = [];
    const tick = new Date("2026-12-20T06:05:00Z"); // 09:05 Europe/Moscow (>= 09:00)
    expect(await scheduler.runDueJobs(async (_uid, text) => { sent.push(text); }, tick)).toBe(1);
    expect(sent[0]).toContain("Доброе утро! (20.12.2026)");

    // Re-running on same localDate must be idempotent
    expect(await scheduler.runDueJobs(async (_uid, text) => { sent.push(text); }, tick)).toBe(0);
    expect(await storage.claimUpdate(1, tick.toISOString())).toBe(true);
    expect(await storage.claimUpdate(2, tick.toISOString())).toBe(false);
  });

  it("delivers non-overlapping morning/midday/evening checkins, due tasks per userId, consolidation >= 04:00, and guards digest_log", async () => {
    const llmCalls: string[] = [];
    const memoryRouter = {
      async chat(opts: { messages: ReadonlyArray<{ content: string | readonly unknown[] }> }) {
        llmCalls.push(String(opts.messages[0]?.content ?? ""));
        return { text: '{"add":[],"delete_ids":[]}', toolCalls: [], provider: "groq" as const, model: "openai/gpt-oss-120b" };
      },
      async transcribe() { return ""; },
    };
    const memory = new MemoryService(storage, memoryRouter);
    for (let i = 0; i < 6; i += 1) await memory.remember(101, "fact", `Факт для ревизии #${i}`);

    const scheduler = new SchedulerService(storage, memoryRouter, BASE_CONFIG, memory);
    const task1 = await scheduler.addTask(101, "Подготовить отчёт", { dueDate: "2026-12-20", dueTime: "10:00", priority: "high" });
    await storage.addTask(202, "Чужая задача", { dueDate: "2026-12-20", dueTime: "09:00", priority: "high" });

    // Morning already satisfied by legacy digest_log -> should not double-send morning at 10:15
    await storage.markDigestSent(101, "2026-12-20");
    const sent: string[] = [];
    const tickMorning = new Date("2026-12-20T07:15:00Z"); // 10:15 MSK (< 14:00)
    expect(await scheduler.runDueJobs(async (_uid, text) => { sent.push(text); }, tickMorning)).toBe(1); // only task1 due
    expect(sent[0]).toContain(`📌 Напоминание по задаче (#${task1}): Подготовить отчёт`);
    expect(await storage.hasConsolidationForDate(101, "2026-12-20")).toBe(true);

    // Midday failure does not mark checkin_log; retry succeeds
    const tickMidday = new Date("2026-12-20T11:30:00Z"); // 14:30 MSK
    let failNext = true;
    await scheduler.runDueJobs(async (_uid, text) => {
      if (failNext) { failNext = false; throw new Error("Telegram timeout"); }
      sent.push(text);
    }, tickMidday);
    expect(await storage.hasCheckinForSlot(101, "2026-12-20", "midday")).toBe(false);
    expect(await scheduler.runDueJobs(async (_uid, text) => { sent.push(text); }, tickMidday)).toBe(1);
    expect(await storage.hasCheckinForSlot(101, "2026-12-20", "midday")).toBe(true);

    // Evening window >= 21:00
    const tickEvening = new Date("2026-12-20T18:10:00Z"); // 21:10 MSK
    expect(await scheduler.runDueJobs(async (_uid, text) => { sent.push(text); }, tickEvening)).toBe(1);
    expect(await storage.hasCheckinForSlot(101, "2026-12-20", "evening")).toBe(true);
    expect(await scheduler.runDueJobs(async (_uid, text) => { sent.push(text); }, tickEvening)).toBe(0);
    expect(llmCalls.some((s) => s.includes("JSON-редактор"))).toBe(true);
  });
});
