import * as d1HabitMetrics from "./d1HabitMetrics";
import * as d1Habits from "./d1Habits";
import * as d1Msgs from "./d1Messages";
import * as d1Tasks from "./d1Tasks";
import { buildFtsMatchQuery, toReminder, toUtcIso, type MemoryRow, type ReminderRow } from "./d1Tasks";
import {
  VALID_MEMORY_CATEGORIES,
  VALID_REMINDER_INTERVALS,
  type AddTaskOptions,
  type ChatMessage,
  type CheckinSlot,
  type ConsolidationRecord,
  type HabitWithStatus,
  type HabitYearlySummary,
  type LogHabitResult,
  type MemoryCategory,
  type MemoryRecord,
  type ReminderInterval,
  type ReminderRecord,
  type Storage,
  type TaskRecord,
  type TaskStatus,
  type TodayTasksSnapshot,
  type ToggleHabitResult,
  type ToggleTaskResult,
  type YearlySummarySnapshot,
} from "./models";

export { buildFtsMatchQuery };

const REM_COLS = "id, user_id, text, run_at_utc, rrule_interval, created_at";

/** Parameterized Cloudflare D1 repository enforcing per-user ownership and UTC normalization. */
export class D1Storage implements Storage {
  constructor(private readonly db: D1Database) {}

  private async runMeta(sql: string, ...params: unknown[]): Promise<D1Result["meta"]> {
    return (await this.db.prepare(sql).bind(...params).run()).meta;
  }

  claimUpdate = (updateId: number, nowIso = new Date().toISOString()): Promise<boolean> =>
    d1Msgs.claimUpdateD1(this.db, updateId, nowIso);

  pruneOldUpdates = (beforeIso: string): Promise<number> => d1Msgs.pruneOldUpdatesD1(this.db, beforeIso);

  addMessage = (userId: number, role: string, content: string, nowIso = new Date().toISOString()): Promise<void> =>
    d1Msgs.addMessageD1(this.db, userId, role, content, nowIso);

  getRecentMessages = (userId: number, limit: number): Promise<ChatMessage[]> =>
    d1Msgs.getRecentMessagesD1(this.db, userId, limit);

  clearMessages = (userId: number): Promise<number> => d1Msgs.clearMessagesD1(this.db, userId);

  hasDigestForDate = (userId: number, localDate: string): Promise<boolean> =>
    d1Msgs.hasDigestForDateD1(this.db, userId, localDate);

  markDigestSent = (userId: number, localDate: string, nowIso = new Date().toISOString()): Promise<void> =>
    d1Msgs.markDigestSentD1(this.db, userId, localDate, nowIso);

  async addMemory(userId: number, category: MemoryCategory, content: string, nowIso = new Date().toISOString()): Promise<number> {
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
    return (res.results ?? []).map(d1Tasks.toMemory);
  }

  searchMemories = (userId: number, query: string, limit = 8): Promise<MemoryRecord[]> =>
    d1Tasks.searchMemoriesD1(this.db, userId, query, limit);

  async deleteMemory(userId: number, memoryId: number): Promise<boolean> {
    const meta = await this.runMeta("DELETE FROM memories WHERE id = ? AND user_id = ?", memoryId, userId);
    return (meta?.changes ?? 0) > 0;
  }

  async clearMemories(userId: number): Promise<number> {
    // D1 meta.changes includes FTS5 shadow rows changed by memories_ad trigger; RETURNING id gives exact count.
    const res = await this.db.prepare("DELETE FROM memories WHERE user_id = ? RETURNING id").bind(userId).all<{ id: number }>();
    return (res.results ?? []).length;
  }

  hasConsolidationForDate = (userId: number, localDate: string): Promise<boolean> =>
    d1Tasks.hasConsolidationForDateD1(this.db, userId, localDate);

  saveConsolidation = (userId: number, localDate: string, summary: string, nowIso?: string): Promise<void> =>
    d1Tasks.saveConsolidationD1(this.db, userId, localDate, summary, nowIso);

  getLatestConsolidation = (userId: number): Promise<ConsolidationRecord | null> =>
    d1Tasks.getLatestConsolidationD1(this.db, userId);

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

  async markReminderSent(reminderId: number, nextRunAtUtc: string | null, sentAtIso = new Date().toISOString()): Promise<void> {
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

  addTask = (userId: number, title: string, opts?: AddTaskOptions): Promise<number> =>
    d1Tasks.addTaskD1(this.db, userId, title, opts);

  listTasks = (userId: number, status?: TaskStatus, dueDate?: string): Promise<TaskRecord[]> =>
    d1Tasks.listTasksD1(this.db, userId, status, dueDate);

  completeTask = (userId: number, taskId: number, completedDate?: string): Promise<boolean> =>
    d1Tasks.completeTaskD1(this.db, userId, taskId, completedDate);

  toggleTask = (userId: number, taskId: number, todayDate: string): Promise<ToggleTaskResult> =>
    d1Habits.toggleTaskD1(this.db, userId, taskId, todayDate);

  rolloverOverdueTasks = (userId: number, todayDate: string): Promise<number> =>
    d1Habits.rolloverOverdueTasksD1(this.db, userId, todayDate);

  getTodayTasksSnapshot = (userId: number, todayDate: string): Promise<TodayTasksSnapshot> =>
    d1Habits.getTodayTasksSnapshotD1(this.db, userId, todayDate);

  deleteTask = (userId: number, taskId: number): Promise<boolean> => d1Tasks.deleteTaskD1(this.db, userId, taskId);

  getDueTasks = (userId: number, localDate: string, localHhmm: string): Promise<TaskRecord[]> =>
    d1Tasks.getDueTasksD1(this.db, userId, localDate, localHhmm);

  markTaskReminded = (userId: number, taskId: number, nowIso?: string): Promise<void> =>
    d1Tasks.markTaskRemindedD1(this.db, userId, taskId, nowIso);

  hasCheckinForSlot = (userId: number, localDate: string, slot: CheckinSlot): Promise<boolean> =>
    d1Tasks.hasCheckinForSlotD1(this.db, userId, localDate, slot);

  markCheckinSent = (userId: number, localDate: string, slot: CheckinSlot, nowIso?: string): Promise<void> =>
    d1Tasks.markCheckinSentD1(this.db, userId, localDate, slot, nowIso);

  addHabit = (userId: number, title: string, nowIso?: string): Promise<number> =>
    d1Habits.addHabitD1(this.db, userId, title, nowIso);

  listHabitsForDate = (userId: number, todayDate: string): Promise<HabitWithStatus[]> =>
    d1Habits.listHabitsForDateD1(this.db, userId, todayDate);

  toggleHabit = (userId: number, habitId: number, todayDate: string, nowIso?: string): Promise<ToggleHabitResult> =>
    d1Habits.toggleHabitD1(this.db, userId, habitId, todayDate, nowIso);

  logHabitValue = (userId: number, habitId: number, todayDate: string, value: number, nowIso?: string): Promise<LogHabitResult> =>
    d1HabitMetrics.logHabitValueD1(this.db, userId, habitId, todayDate, value, nowIso);

  getYearlyHabitSummary = (userId: number, year: number, todayDate: string): Promise<YearlySummarySnapshot> =>
    d1HabitMetrics.getYearlyHabitSummaryD1(this.db, userId, year, todayDate);

  deleteHabit = (userId: number, habitId: number): Promise<boolean> =>
    d1Habits.deleteHabitD1(this.db, userId, habitId);
}
