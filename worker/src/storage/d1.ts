import {
  VALID_MEMORY_CATEGORIES,
  VALID_REMINDER_INTERVALS,
  type ChatMessage,
  type MemoryCategory,
  type MemoryRecord,
  type ReminderInterval,
  type ReminderRecord,
  type Storage,
} from "./models";

interface MessageRow { id: number; user_id: number; role: string; content: string; created_at: string; }
interface MemoryRow { id: number; user_id: number; category: string; content: string; created_at: string; }
interface ReminderRow { id: number; user_id: number; text: string; run_at_utc: string; rrule_interval: string | null; created_at: string; }

const REM_COLS = "id, user_id, text, run_at_utc, rrule_interval, created_at";

function toUtcIso(raw: string): string {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO timestamp: ${raw}`);
  return new Date(ms).toISOString();
}

function isMemoryCategory(value: string): value is MemoryCategory {
  return VALID_MEMORY_CATEGORIES.has(value);
}

function toMemory(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    userId: row.user_id,
    category: isMemoryCategory(row.category) ? row.category : "knowledge",
    content: row.content,
    createdAt: row.created_at,
  };
}

function toReminder(row: ReminderRow): ReminderRecord {
  return {
    id: row.id,
    userId: row.user_id,
    text: row.text,
    runAtUtc: row.run_at_utc,
    rruleInterval: row.rrule_interval === "daily" ? "daily" : null,
    createdAt: row.created_at,
  };
}

/** Parameterized Cloudflare D1 repository enforcing per-user ownership and UTC normalization. */
export class D1Storage implements Storage {
  constructor(private readonly db: D1Database) {}

  private async runMeta(sql: string, ...params: unknown[]): Promise<D1Result["meta"]> {
    return (await this.db.prepare(sql).bind(...params).run()).meta;
  }

  async claimUpdate(updateId: number, nowIso = new Date().toISOString()): Promise<boolean> {
    const meta = await this.runMeta(
      "INSERT OR IGNORE INTO processed_updates (update_id, created_at) VALUES (?, ?)",
      updateId,
      toUtcIso(nowIso),
    );
    return (meta?.changes ?? 0) > 0;
  }

  async pruneOldUpdates(beforeIso: string): Promise<number> {
    const meta = await this.runMeta("DELETE FROM processed_updates WHERE created_at < ?", toUtcIso(beforeIso));
    return meta?.changes ?? 0;
  }

  async addMessage(userId: number, role: string, content: string, nowIso = new Date().toISOString()): Promise<void> {
    await this.runMeta(
      "INSERT INTO messages (user_id, role, content, created_at) VALUES (?, ?, ?, ?)",
      userId, role, content, toUtcIso(nowIso),
    );
  }

  async getRecentMessages(userId: number, limit: number): Promise<ChatMessage[]> {
    if (!Number.isInteger(limit) || limit <= 0) return [];
    const res = await this.db
      .prepare("SELECT id, user_id, role, content, created_at FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT ?")
      .bind(userId, limit)
      .all<MessageRow>();
    return (res.results ?? []).reverse().map((r) => ({
      id: r.id, userId: r.user_id, role: r.role, content: r.content, createdAt: r.created_at,
    }));
  }

  async clearMessages(userId: number): Promise<number> {
    return (await this.runMeta("DELETE FROM messages WHERE user_id = ?", userId))?.changes ?? 0;
  }

  async addMemory(
    userId: number,
    category: MemoryCategory,
    content: string,
    nowIso = new Date().toISOString(),
  ): Promise<number> {
    if (!VALID_MEMORY_CATEGORIES.has(category)) throw new Error(`Unsupported memory category: ${category}`);
    const cleaned = content.trim();
    if (!cleaned) throw new Error("Memory content cannot be empty.");

    const existing = await this.db
      .prepare("SELECT id, content FROM memories WHERE user_id = ? ORDER BY id ASC")
      .bind(userId)
      .all<{ id: number; content: string }>();
    const folded = cleaned.toLowerCase();
    for (const row of existing.results ?? []) {
      if (row.content.trim().toLowerCase() === folded) return row.id;
    }

    const meta = await this.runMeta(
      "INSERT INTO memories (user_id, category, content, created_at) VALUES (?, ?, ?, ?)",
      userId, category, cleaned, toUtcIso(nowIso),
    );
    return Number(meta.last_row_id);
  }

  async listMemories(userId: number): Promise<MemoryRecord[]> {
    const res = await this.db
      .prepare("SELECT id, user_id, category, content, created_at FROM memories WHERE user_id = ? ORDER BY id ASC")
      .bind(userId)
      .all<MemoryRow>();
    return (res.results ?? []).map(toMemory);
  }

  async deleteMemory(userId: number, memoryId: number): Promise<boolean> {
    const meta = await this.runMeta("DELETE FROM memories WHERE id = ? AND user_id = ?", memoryId, userId);
    return (meta?.changes ?? 0) > 0;
  }

  async clearMemories(userId: number): Promise<number> {
    return (await this.runMeta("DELETE FROM memories WHERE user_id = ?", userId))?.changes ?? 0;
  }

  async getSetting(userId: number, key: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT value FROM settings WHERE user_id = ? AND key = ?")
      .bind(userId, key)
      .first<{ value: string }>();
    return row ? row.value : null;
  }

  async setSetting(userId: number, key: string, value: string): Promise<void> {
    await this.runMeta(
      "INSERT INTO settings (user_id, key, value) VALUES (?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value",
      userId, key, value,
    );
  }

  async addReminder(
    userId: number,
    text: string,
    runAtUtc: string,
    rruleInterval: ReminderInterval | null,
    nowIso = new Date().toISOString(),
  ): Promise<number> {
    const cleaned = text.trim();
    if (!cleaned) throw new Error("Reminder text cannot be empty.");
    if (rruleInterval !== null && !VALID_REMINDER_INTERVALS.has(rruleInterval)) {
      throw new Error(`Unsupported reminder interval: ${rruleInterval}`);
    }
    const meta = await this.runMeta(
      "INSERT INTO reminders (user_id, text, run_at_utc, rrule_interval, sent_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
      userId, cleaned, toUtcIso(runAtUtc), rruleInterval, toUtcIso(nowIso),
    );
    return Number(meta.last_row_id);
  }

  async listReminders(userId: number): Promise<ReminderRecord[]> {
    const res = await this.db
      .prepare(`SELECT ${REM_COLS} FROM reminders WHERE user_id = ? AND sent_at IS NULL ORDER BY run_at_utc ASC, id ASC`)
      .bind(userId)
      .all<ReminderRow>();
    return (res.results ?? []).map(toReminder);
  }

  async getDueReminders(nowIso: string): Promise<ReminderRecord[]> {
    const res = await this.db
      .prepare(`SELECT ${REM_COLS} FROM reminders WHERE sent_at IS NULL AND run_at_utc <= ? ORDER BY run_at_utc ASC, id ASC`)
      .bind(toUtcIso(nowIso))
      .all<ReminderRow>();
    return (res.results ?? []).map(toReminder);
  }

  async markReminderSent(
    reminderId: number,
    nextRunAtUtc: string | null,
    sentAtIso = new Date().toISOString(),
  ): Promise<void> {
    if (nextRunAtUtc !== null) {
      await this.runMeta("UPDATE reminders SET run_at_utc = ?, sent_at = NULL WHERE id = ?", toUtcIso(nextRunAtUtc), reminderId);
      return;
    }
    await this.runMeta("UPDATE reminders SET sent_at = ? WHERE id = ?", toUtcIso(sentAtIso), reminderId);
  }

  async deleteReminder(userId: number, reminderId: number): Promise<boolean> {
    const meta = await this.runMeta("DELETE FROM reminders WHERE id = ? AND user_id = ?", reminderId, userId);
    return (meta?.changes ?? 0) > 0;
  }

  async hasDigestForDate(userId: number, localDate: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS found FROM digest_log WHERE user_id = ? AND local_date = ?")
      .bind(userId, localDate)
      .first<{ found: number }>();
    return row !== null;
  }

  async markDigestSent(userId: number, localDate: string, nowIso = new Date().toISOString()): Promise<void> {
    await this.runMeta(
      "INSERT OR IGNORE INTO digest_log (user_id, local_date, sent_at) VALUES (?, ?, ?)",
      userId, localDate, toUtcIso(nowIso),
    );
  }
}
