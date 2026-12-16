import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { buildFtsMatchQuery, D1Storage } from "../src/storage/d1";

describe("Stage 01b: D1Storage", () => {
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
      env.DB.prepare("DELETE FROM consolidation_log"),
      env.DB.prepare("DELETE FROM tasks"),
      env.DB.prepare("DELETE FROM checkin_log"),
    ]);
    storage = new D1Storage(env.DB);
  });

  it("deduplicates update_id atomically and prunes old entries", async () => {
    expect(await storage.claimUpdate(100, "2026-12-01T00:00:00Z")).toBe(true);
    expect(await storage.claimUpdate(100, "2026-12-01T00:01:00Z")).toBe(false);
    expect(await storage.claimUpdate(101, "2026-12-15T00:00:00Z")).toBe(true);

    expect(await storage.pruneOldUpdates("2026-12-10T00:00:00Z")).toBe(1);
    expect(await storage.claimUpdate(100, "2026-12-16T00:00:00Z")).toBe(true);
    expect(await storage.claimUpdate(101, "2026-12-16T00:00:00Z")).toBe(false);
  });

  it("stores, reads chronologically, and clears chat messages", async () => {
    await storage.addMessage(1, "user", "first");
    await storage.addMessage(1, "assistant", "second");
    await storage.addMessage(1, "user", "third");
    await storage.addMessage(2, "user", "other user");

    expect(await storage.getRecentMessages(1, 0)).toEqual([]);
    expect(await storage.getRecentMessages(1, Number.NaN)).toEqual([]);
    const recent = await storage.getRecentMessages(1, 2);
    expect(recent.map((m) => m.content)).toEqual(["second", "third"]);

    expect(await storage.clearMessages(1)).toBe(3);
    expect(await storage.getRecentMessages(1, 10)).toEqual([]);
    expect(await storage.getRecentMessages(2, 10)).toHaveLength(1);
  });

  it("deduplicates Cyrillic memories case-insensitively and enforces user_id isolation", async () => {
    const id1 = await storage.addMemory(1, "fact", "Люблю Кофе");
    const id2 = await storage.addMemory(1, "fact", " люблю кофе ");
    const idOther = await storage.addMemory(2, "fact", "люблю кофе");

    expect(id2).toBe(id1);
    expect(idOther).not.toBe(id1);
    await expect(storage.addMemory(1, "rule", "   ")).rejects.toThrow();

    expect(await storage.deleteMemory(2, id1)).toBe(false);
    expect(await storage.deleteMemory(1, id1)).toBe(true);
    expect(await storage.listMemories(1)).toEqual([]);
    expect(await storage.clearMemories(2)).toBe(1);
  });

  it("reads missing setting as null and upserts values", async () => {
    expect(await storage.getSetting(1, "model")).toBeNull();
    await storage.setSetting(1, "model", "smart");
    await storage.setSetting(1, "model", "ultra");
    expect(await storage.getSetting(1, "model")).toBe("ultra");
  });

  it("manages one-shot and daily reminders, IDOR checks, and digest logs", async () => {
    const oneShotId = await storage.addReminder(1, "Позвонить", "2026-12-16T10:00:00Z", null);
    const dailyId = await storage.addReminder(1, "Зарядка", "2026-12-16T09:00:00Z", "daily");
    const futureId = await storage.addReminder(1, "Будущее", "2026-12-20T09:00:00Z", null);

    expect(await storage.deleteReminder(2, oneShotId)).toBe(false);
    const due = await storage.getDueReminders("2026-12-16T10:00:00.250Z");
    expect(due.map((r) => r.id)).toEqual([dailyId, oneShotId]);

    await storage.markReminderSent(oneShotId, null);
    await storage.markReminderSent(dailyId, "2026-12-17T09:00:00Z");

    const remaining = await storage.listReminders(1);
    expect(remaining.map((r) => [r.id, r.runAtUtc])).toEqual([
      [dailyId, "2026-12-17T09:00:00.000Z"],
      [futureId, "2026-12-20T09:00:00.000Z"],
    ]);

    expect(await storage.deleteReminder(1, dailyId)).toBe(true);
    expect(await storage.hasDigestForDate(1, "2026-12-16")).toBe(false);
    await storage.markDigestSent(1, "2026-12-16");
    await storage.markDigestSent(1, "2026-12-16");
    expect(await storage.hasDigestForDate(1, "2026-12-16")).toBe(true);
  });

  it("supports FTS5 Cyrillic/Latin search, safe query escaping, delete triggers, and user isolation", async () => {
    expect(buildFtsMatchQuery('Привет! * "тест": (ok) no OR NOT тест')).toBe('"привет" OR "тест" OR "not"');

    const m1 = await storage.addMemory(1, "lesson", "Для схемы дня использовать короткие блоки и блок-схемы");
    const m2 = await storage.addMemory(1, "knowledge", "TypeScript Cloudflare Workers D1 FTS5");
    await storage.addMemory(2, "lesson", "Чужой секретный урок про схемы дня");

    const foundCyr = await storage.searchMemories(1, 'Схемы дня: (блок-схемы)? * "!', 5);
    expect(foundCyr.map((m) => m.id)).toEqual([m1]);
    expect(foundCyr[0]?.category).toBe("lesson");

    const foundLat = await storage.searchMemories(1, "cloudflare fts5");
    expect(foundLat.map((m) => m.id)).toEqual([m2]);

    expect(await storage.searchMemories(1, "а б в")).toEqual([]);
    expect(await storage.searchMemories(1, "схемы", 0)).toEqual([]);

    expect(await storage.deleteMemory(1, m1)).toBe(true);
    expect(await storage.searchMemories(1, "схемы дня")).toEqual([]);
  });

  it("manages tasks, due reminders per userId, consolidation_log, and checkin_log", async () => {
    await expect(storage.addTask(1, "   ")).rejects.toThrow();
    await expect(storage.addTask(1, "Баг", { dueDate: "2026-02-30" })).rejects.toThrow();
    await expect(storage.addTask(1, "Баг", { dueTime: "25:00" })).rejects.toThrow();
    await expect(storage.addTask(1, "Баг", { priority: "urgent" as "high" })).rejects.toThrow();

    const tLow = await storage.addTask(1, "Почитать", { priority: "low", dueDate: "2026-12-17", dueTime: "   " });
    const tHigh = await storage.addTask(1, "Созвон", { priority: "high", dueDate: "2026-12-17", dueTime: "10:00" });
    const tFuture = await storage.addTask(1, "Вечер", { priority: "normal", dueDate: "2026-12-17", dueTime: "18:00" });
    const tOther = await storage.addTask(2, "Чужая задача", { priority: "high", dueDate: "2026-12-17", dueTime: "09:00" });

    expect((await storage.listTasks(1, "todo")).map((t) => t.id)).toEqual([tHigh, tFuture, tLow]);
    expect(await storage.completeTask(2, tHigh)).toBe(false);

    const dueU1 = await storage.getDueTasks(1, "2026-12-17", "10:30");
    expect(dueU1.map((t) => t.id)).toEqual([tHigh]);
    await storage.markTaskReminded(2, tHigh); // wrong user ignored
    expect((await storage.getDueTasks(1, "2026-12-17", "10:30")).map((t) => t.id)).toEqual([tHigh]);

    await storage.markTaskReminded(1, tHigh);
    expect(await storage.getDueTasks(1, "2026-12-17", "10:30")).toEqual([]);
    expect(await storage.completeTask(1, tHigh)).toBe(true);
    expect((await storage.listTasks(1, "done")).map((t) => t.id)).toEqual([tHigh]);
    expect(await storage.deleteTask(1, tLow)).toBe(true);
    expect((await storage.getDueTasks(2, "2026-12-17", "10:30")).map((t) => t.id)).toEqual([tOther]);

    expect(await storage.hasConsolidationForDate(1, "2026-12-17")).toBe(false);
    await storage.saveConsolidation(1, "2026-12-17", "Объединено 2 дубля");
    await storage.saveConsolidation(1, "2026-12-17", "Дубль записи");
    expect(await storage.hasConsolidationForDate(1, "2026-12-17")).toBe(true);
    expect((await storage.getLatestConsolidation(1))?.summary).toBe("Объединено 2 дубля");

    expect(await storage.hasCheckinForSlot(1, "2026-12-17", "morning")).toBe(false);
    await storage.markCheckinSent(1, "2026-12-17", "morning");
    expect(await storage.hasCheckinForSlot(1, "2026-12-17", "morning")).toBe(true);
    expect(await storage.hasCheckinForSlot(1, "2026-12-17", "midday")).toBe(false);
  });
});
