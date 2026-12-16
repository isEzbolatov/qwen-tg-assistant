import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { D1Storage } from "../src/storage/d1";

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
});
