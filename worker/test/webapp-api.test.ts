import { applyD1Migrations, createExecutionContext, createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAppConfig, type RuntimeEnv } from "../src/config/env";
import worker from "../src/index";
import { SchedulerService } from "../src/services/scheduler";
import { D1Storage } from "../src/storage/d1";
import { verifyTelegramInitData } from "../src/webapp/initDataAuth";

const BOT_TOKEN = "12345:SECRET_TOKEN";
const TEST_ENV: Env & RuntimeEnv = {
  ...env,
  TELEGRAM_BOT_TOKEN: BOT_TOKEN,
  WEBHOOK_SECRET: "hook_secret_123",
  ALLOWED_USER_IDS: "101",
  GROQ_API_KEY: "gsk_test_only",
};

const UTF8 = new TextEncoder();

async function signInitData(
  userId: number,
  botToken = BOT_TOKEN,
  authDate = Math.floor(Date.now() / 1000),
): Promise<string> {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDate));
  params.set("query_id", "AAEAAAE");
  params.set("user", JSON.stringify({ id: userId, first_name: "Ismail" }));

  const pairs = Array.from(params.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const checkStr = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const k1 = await crypto.subtle.importKey("raw", UTF8.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secretBytes = new Uint8Array(await crypto.subtle.sign("HMAC", k1, UTF8.encode(botToken)));
  const k2 = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k2, UTF8.encode(checkStr)));
  const hashHex = Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
  params.set("hash", hashHex);
  return params.toString();
}

async function apiReq(
  path: string,
  opts: { method?: string; initData?: string | null; body?: unknown; rawBody?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.initData !== null) {
    headers.Authorization = `tma ${opts.initData ?? (await signInitData(101))}`;
  }
  if (opts.body !== undefined || opts.rawBody !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const req = new Request(`https://bot.example.com${path}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.rawBody ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  return worker.fetch(req, TEST_ENV, createExecutionContext());
}

describe("Stage 03: Mini App HMAC auth, focus timer, and /api/*", () => {
  let storage: D1Storage;

  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM tasks"),
      env.DB.prepare("DELETE FROM habits"),
      env.DB.prepare("DELETE FROM habit_logs"),
      env.DB.prepare("DELETE FROM reminders"),
      env.DB.prepare("DELETE FROM settings"),
      env.DB.prepare("DELETE FROM checkin_log"),
      env.DB.prepare("DELETE FROM digest_log"),
    ]);
    storage = new D1Storage(env.DB);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("verifies Telegram initData HMAC, auth_date window, tampering, and ALLOWED_USER_IDS", async () => {
    const allowed = new Set([101]);
    const nowSec = Math.floor(Date.now() / 1000);
    const valid = await signInitData(101, BOT_TOKEN, nowSec);
    expect(await verifyTelegramInitData(valid, BOT_TOKEN, allowed, nowSec)).toEqual({ userId: 101, authDate: nowSec });

    // Tampered user payload
    const tampered = valid.replace("101", "102");
    await expect(verifyTelegramInitData(tampered, BOT_TOKEN, allowed, nowSec)).rejects.toMatchObject({ status: 401 });

    // Expired (> 24h) & future skew (> +60s)
    const expired = await signInitData(101, BOT_TOKEN, nowSec - 86_500);
    await expect(verifyTelegramInitData(expired, BOT_TOKEN, allowed, nowSec)).rejects.toMatchObject({ status: 401 });
    const future = await signInitData(101, BOT_TOKEN, nowSec + 120);
    await expect(verifyTelegramInitData(future, BOT_TOKEN, allowed, nowSec)).rejects.toMatchObject({ status: 401 });

    // Valid HMAC signature, but stranger user -> 403
    const stranger = await signInitData(999, BOT_TOKEN, nowSec);
    await expect(verifyTelegramInitData(stranger, BOT_TOKEN, allowed, nowSec)).rejects.toMatchObject({ status: 403 });

    // Endpoint guards: missing auth, 403 stranger, 413 oversized, 400 malformed JSON, 404 unknown
    const noAuth = await apiReq("/api/dashboard", { initData: null });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("Cache-Control")).toBe("no-store");
    expect((await apiReq("/api/dashboard", { initData: stranger })).status).toBe(403);
    expect((await apiReq("/api/tasks", { method: "POST", rawBody: JSON.stringify({ title: "a".repeat(20_000) }) })).status).toBe(413);
    expect((await apiReq("/api/tasks", { method: "POST", rawBody: "{bad-json" })).status).toBe(400);
    expect((await apiReq("/api/unknown")).status).toBe(404);
  });

  it("performs tasks, rollover, habits CRUD and computes today snapshot cleanly via /api/*", async () => {
    await storage.addTask(101, "Вчерашнее", { dueDate: "2020-01-01", priority: "high" });

    const r1 = await apiReq("/api/tasks", { method: "POST", body: { title: "Созвон", dueTime: "11:00", priority: "high" } });
    expect(r1.status).toBe(201);
    const d1 = (await r1.json()) as { tasks: Array<{ id: number; title: string; status: string }>; overdueCount: number };
    expect(d1.overdueCount).toBe(1);
    expect(d1.tasks.map((t) => t.title)).toEqual(["Созвон"]);
    const taskId = d1.tasks[0]!.id;

    const rRoll = await apiReq("/api/tasks/rollover", { method: "POST" });
    expect(rRoll.status).toBe(200);
    const dRoll = (await rRoll.json()) as { moved: number; overdueCount: number; tasks: Array<{ id: number; title: string }> };
    expect(dRoll.moved).toBe(1);
    expect(dRoll.overdueCount).toBe(0);
    expect(dRoll.tasks).toHaveLength(2);

    const rTog = await apiReq(`/api/tasks/${taskId}/toggle`, { method: "POST" });
    expect(rTog.status).toBe(200);
    const dTog = (await rTog.json()) as { tasks: Array<{ id: number; status: string }> };
    expect(dTog.tasks.find((t) => t.id === taskId)?.status).toBe("done");

    const rHabAdd = await apiReq("/api/habits", { method: "POST", body: { title: "Чтение 20 мин" } });
    expect(rHabAdd.status).toBe(201);
    const dHab = (await rHabAdd.json()) as { habits: Array<{ id: number; doneToday: boolean; streak: number }> };
    const habitId = dHab.habits[0]!.id;

    const rHabTog = await apiReq(`/api/habits/${habitId}/toggle`, { method: "POST" });
    expect(rHabTog.status).toBe(200);
    const dHabTog = (await rHabTog.json()) as { habits: Array<{ doneToday: boolean; streak: number }> };
    expect(dHabTog.habits[0]).toMatchObject({ doneToday: true, streak: 1 });

    expect((await apiReq(`/api/habits/${habitId}`, { method: "DELETE" })).status).toBe(200);
    expect((await apiReq(`/api/tasks/${taskId}`, { method: "DELETE" })).status).toBe(200);
    expect((await apiReq(`/api/tasks/${taskId}`, { method: "DELETE" })).status).toBe(404);
  });

  it("manages focus timers (25/50m), cancels on replace/complete/delete, and delivers Cron ping", async () => {
    const fakeLlm = { async chat() { return { text: "", toolCalls: [], provider: "groq" as const, model: "m" }; }, async transcribe() { return ""; } };
    const today = await new SchedulerService(storage, fakeLlm, loadAppConfig(TEST_ENV)).getTodayLocalDate(101);
    const t1 = await storage.addTask(101, "Написать отчёт", { dueDate: today });
    const t2 = await storage.addTask(101, "Проверить пуш", { dueDate: today });

    expect((await apiReq("/api/focus", { method: "POST", body: { taskId: t1, minutes: 15 } })).status).toBe(400);
    expect((await apiReq("/api/focus", { method: "POST", body: { taskId: 99999, minutes: 25 } })).status).toBe(404);

    // Start 25m focus on t1, then replace with 50m on t2 -> prior reminder deleted
    const f1 = await apiReq("/api/focus", { method: "POST", body: { taskId: t1, minutes: 25 } });
    expect(f1.status).toBe(200);
    expect((await storage.listReminders(101))).toHaveLength(1);

    const f2 = await apiReq("/api/focus", { method: "POST", body: { taskId: t2, minutes: 50 } });
    expect(f2.status).toBe(200);
    const rems = await storage.listReminders(101);
    expect(rems).toHaveLength(1);
    expect(rems[0]?.text).toContain("50 мин");
    expect(rems[0]?.text).toContain("Проверить пуш");

    // Toggling focused task to done clears activeFocus & deletes reminder
    await apiReq(`/api/tasks/${t2}/toggle`, { method: "POST" });
    const dashAfterDone = (await (await apiReq("/api/dashboard")).json()) as { activeFocus: unknown };
    expect(dashAfterDone.activeFocus).toBeNull();
    expect(await storage.listReminders(101)).toHaveLength(0);

    // Deleting focused task clears activeFocus & deletes reminder; Cron fires expired focus reminder
    await apiReq(`/api/tasks/${t2}/toggle`, { method: "POST" });
    await apiReq("/api/focus", { method: "POST", body: { taskId: t2, minutes: 25 } });
    await apiReq(`/api/tasks/${t2}`, { method: "DELETE" });
    expect(await storage.listReminders(101)).toHaveLength(0);

    // Explicit DELETE /api/focus cancels active timer & deletes reminder
    await apiReq("/api/focus", { method: "POST", body: { taskId: t1, minutes: 25 } });
    const fDel = await apiReq("/api/focus", { method: "DELETE" });
    expect(fDel.status).toBe(200);
    expect(await fDel.json()).toEqual({ activeFocus: null });
    expect(await storage.listReminders(101)).toHaveLength(0);

    // Verify Cron delivery on an expired focus reminder
    const pastEnd = new Date(Date.now() - 10_000).toISOString();
    await storage.addReminder(101, "🎯 Фокус (25 мин) завершён: Написать отчёт.", pastEnd, null);
    await storage.setSetting(101, "checkins_enabled", "0");
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/sendMessage")) {
        sent.push((JSON.parse(String(init?.body ?? "{}")) as { text: string }).text);
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    });
    await worker.scheduled(createScheduledController({ cron: "*/5 * * * *" }), TEST_ENV, createExecutionContext());
    expect(sent.some((m) => m.includes("Фокус (25 мин) завершён: Написать отчёт"))).toBe(true);
  });
});
