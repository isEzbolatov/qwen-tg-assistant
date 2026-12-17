import {
  VALID_CHECKIN_SLOTS,
  VALID_MEMORY_CATEGORIES,
  VALID_TASK_PRIORITIES,
  validateCalendarDate,
  type AddTaskOptions,
  type CheckinSlot,
  type ConsolidationRecord,
  type MemoryCategory,
  type MemoryRecord,
  type ReminderRecord,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus,
} from "./models";

export interface MemoryRow { id: number; user_id: number; category: string; content: string; created_at: string; }
export interface ReminderRow { id: number; user_id: number; text: string; run_at_utc: string; rrule_interval: string | null; created_at: string; }
export interface TaskRow {
  id: number;
  user_id: number;
  title: string;
  due_date: string | null;
  due_time: string | null;
  priority: string;
  status: string;
  reminded_at: string | null;
  completed_date: string | null;
  created_at: string;
}
interface ConsolidationRow { id: number; user_id: number; local_date: string; summary: string; created_at: string; }

const FTS_TOKEN_RE = /[\p{L}\p{N}]+/gu;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const TASK_COLS = "id, user_id, title, due_date, due_time, priority, status, reminded_at, completed_date, created_at";
const MAX_TASK_TITLE_LEN = 300;

export function toUtcIso(raw: string): string {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO timestamp: ${raw}`);
  return new Date(ms).toISOString();
}

export function toMemory(row: MemoryRow): MemoryRecord {
  const category: MemoryCategory = VALID_MEMORY_CATEGORIES.has(row.category)
    ? (row.category as MemoryCategory)
    : "knowledge";
  return { id: row.id, userId: row.user_id, category, content: row.content, createdAt: row.created_at };
}

export function toReminder(row: ReminderRow): ReminderRecord {
  return {
    id: row.id,
    userId: row.user_id,
    text: row.text,
    runAtUtc: row.run_at_utc,
    rruleInterval: row.rrule_interval === "daily" ? "daily" : null,
    createdAt: row.created_at,
  };
}

export function toTask(row: TaskRow): TaskRecord {
  const priority: TaskPriority = VALID_TASK_PRIORITIES.has(row.priority) ? (row.priority as TaskPriority) : "normal";
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    dueDate: row.due_date,
    dueTime: row.due_time,
    priority,
    status: row.status === "done" ? "done" : "todo",
    remindedAt: row.reminded_at,
    completedDate: row.completed_date ?? null,
    createdAt: row.created_at,
  };
}

export function validateTaskDate(raw: string): string {
  const match = DATE_RE.exec(raw.trim());
  if (!match || !validateCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
    throw new Error("Некорректная дата задачи (ожидается YYYY-MM-DD).");
  }
  return match[0];
}

export function buildFtsMatchQuery(raw: string): string {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const m of raw.matchAll(FTS_TOKEN_RE)) {
    const token = m[0].toLowerCase();
    if (token.length < 3 || seen.has(token)) continue;
    seen.add(token);
    tokens.push(`"${token}"`);
    if (tokens.length >= 8) break;
  }
  return tokens.join(" OR ");
}

export async function searchMemoriesD1(
  db: D1Database,
  userId: number,
  query: string,
  limit = 8,
): Promise<MemoryRecord[]> {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const matchExpr = buildFtsMatchQuery(query);
  if (!matchExpr) return [];
  const capped = Math.min(limit, 50);
  try {
    const res = await db
      .prepare(
        "SELECT m.id, m.user_id, m.category, m.content, m.created_at " +
          "FROM memories_fts f JOIN memories m ON m.id = f.rowid " +
          "WHERE memories_fts MATCH ? AND m.user_id = ? " +
          "ORDER BY bm25(memories_fts) ASC, m.id DESC LIMIT ?",
      )
      .bind(matchExpr, userId, capped)
      .all<MemoryRow>();
    return (res.results ?? []).map(toMemory);
  } catch (err) {
    console.warn(JSON.stringify({ event: "fts_search_failed", detail: err instanceof Error ? err.name : "Error" }));
    return [];
  }
}

export async function hasConsolidationForDateD1(db: D1Database, userId: number, localDate: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS found FROM consolidation_log WHERE user_id = ? AND local_date = ?")
    .bind(userId, localDate)
    .first<{ found: number }>();
  return row !== null;
}

export async function saveConsolidationD1(
  db: D1Database,
  userId: number,
  localDate: string,
  summary: string,
  nowIso = new Date().toISOString(),
): Promise<void> {
  await db
    .prepare("INSERT OR IGNORE INTO consolidation_log (user_id, local_date, summary, created_at) VALUES (?, ?, ?, ?)")
    .bind(userId, localDate, summary.trim().slice(0, 1000), toUtcIso(nowIso))
    .run();
}

export async function getLatestConsolidationD1(db: D1Database, userId: number): Promise<ConsolidationRecord | null> {
  const row = await db
    .prepare("SELECT id, user_id, local_date, summary, created_at FROM consolidation_log WHERE user_id = ? ORDER BY local_date DESC, id DESC LIMIT 1")
    .bind(userId)
    .first<ConsolidationRow>();
  return row ? { id: row.id, userId: row.user_id, localDate: row.local_date, summary: row.summary, createdAt: row.created_at } : null;
}

export async function addTaskD1(db: D1Database, userId: number, title: string, opts: AddTaskOptions = {}): Promise<number> {
  const cleaned = title.trim().slice(0, MAX_TASK_TITLE_LEN).trim();
  if (!cleaned) throw new Error("Название задачи не может быть пустым.");
  const priority = opts.priority ?? "normal";
  if (!VALID_TASK_PRIORITIES.has(priority)) throw new Error(`Unsupported task priority: ${priority}`);
  const dueDate = opts.dueDate?.trim() ? validateTaskDate(opts.dueDate) : null;
  const dueTime = opts.dueTime?.trim() || null;
  if (dueTime !== null && !TIME_RE.test(dueTime)) throw new Error("Некорректное время задачи (ожидается HH:MM).");
  const res = await db
    .prepare("INSERT INTO tasks (user_id, title, due_date, due_time, priority, status, reminded_at, completed_date, created_at) VALUES (?, ?, ?, ?, ?, 'todo', NULL, NULL, ?)")
    .bind(userId, cleaned, dueDate, dueTime, priority, toUtcIso(opts.nowIso ?? new Date().toISOString()))
    .run();
  return Number(res.meta.last_row_id);
}

export async function listTasksD1(db: D1Database, userId: number, status: TaskStatus = "todo", dueDate?: string): Promise<TaskRecord[]> {
  const sql = dueDate
    ? `SELECT ${TASK_COLS} FROM tasks WHERE user_id = ? AND status = ? AND due_date = ? ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, COALESCE(due_time, '99:99'), id ASC`
    : `SELECT ${TASK_COLS} FROM tasks WHERE user_id = ? AND status = ? ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, COALESCE(due_date, '9999-99-99'), COALESCE(due_time, '99:99'), id ASC`;
  const stmt = dueDate ? db.prepare(sql).bind(userId, status, dueDate) : db.prepare(sql).bind(userId, status);
  const res = await stmt.all<TaskRow>();
  return (res.results ?? []).map(toTask);
}

export async function completeTaskD1(
  db: D1Database,
  userId: number,
  taskId: number,
  completedDate?: string,
): Promise<boolean> {
  const validDate = completedDate?.trim() ? validateTaskDate(completedDate) : null;
  const res = validDate
    ? await db
        .prepare("UPDATE tasks SET status = 'done', completed_date = ? WHERE id = ? AND user_id = ? AND status = 'todo'")
        .bind(validDate, taskId, userId)
        .run()
    : await db
        .prepare("UPDATE tasks SET status = 'done' WHERE id = ? AND user_id = ? AND status = 'todo'")
        .bind(taskId, userId)
        .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function deleteTaskD1(db: D1Database, userId: number, taskId: number): Promise<boolean> {
  const res = await db.prepare("DELETE FROM tasks WHERE id = ? AND user_id = ?").bind(taskId, userId).run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function getDueTasksD1(db: D1Database, userId: number, localDate: string, localHhmm: string): Promise<TaskRecord[]> {
  const res = await db
    .prepare(
      `SELECT ${TASK_COLS} FROM tasks WHERE user_id = ? AND status = 'todo' AND reminded_at IS NULL AND due_date = ? AND due_time IS NOT NULL AND due_time <= ? ORDER BY due_time ASC, id ASC`,
    )
    .bind(userId, localDate, localHhmm)
    .all<TaskRow>();
  return (res.results ?? []).map(toTask);
}

export async function markTaskRemindedD1(db: D1Database, userId: number, taskId: number, nowIso = new Date().toISOString()): Promise<void> {
  await db.prepare("UPDATE tasks SET reminded_at = ? WHERE id = ? AND user_id = ?").bind(toUtcIso(nowIso), taskId, userId).run();
}

export async function hasCheckinForSlotD1(db: D1Database, userId: number, localDate: string, slot: CheckinSlot): Promise<boolean> {
  if (!VALID_CHECKIN_SLOTS.has(slot)) throw new Error(`Unsupported checkin slot: ${slot}`);
  const row = await db
    .prepare("SELECT 1 AS found FROM checkin_log WHERE user_id = ? AND local_date = ? AND slot = ?")
    .bind(userId, localDate, slot)
    .first<{ found: number }>();
  return row !== null;
}

export async function markCheckinSentD1(db: D1Database, userId: number, localDate: string, slot: CheckinSlot, nowIso = new Date().toISOString()): Promise<void> {
  if (!VALID_CHECKIN_SLOTS.has(slot)) throw new Error(`Unsupported checkin slot: ${slot}`);
  await db
    .prepare("INSERT OR IGNORE INTO checkin_log (user_id, local_date, slot, sent_at) VALUES (?, ?, ?, ?)")
    .bind(userId, localDate, slot, toUtcIso(nowIso))
    .run();
}
