import { TASK_COLS, toTask, toUtcIso, validateTaskDate, type TaskRow } from "./d1Tasks";
import type { HabitWithStatus, TodayTasksSnapshot, ToggleHabitResult, ToggleTaskResult } from "./models";

interface HabitRow {
  id: number;
  user_id: number;
  title: string;
  unit: string | null;
  default_value: number;
  created_at: string;
}

const MAX_HABIT_TITLE_LEN = 120;
export const STREAK_LOOKBACK_DAYS = 365;
const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Shifts a validated YYYY-MM-DD calendar date by `deltaDays` in UTC without DST drift. */
export function shiftCalendarDate(isoDate: string, deltaDays: number): string {
  const valid = validateTaskDate(isoDate);
  const [y, m, d] = valid.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** Computes consecutive-day streak from today (or yesterday if not checked off yet today). */
export function computeHabitStreak(loggedDates: readonly string[], todayDate: string): number {
  const validToday = validateTaskDate(todayDate);
  if (loggedDates.length === 0) return 0;
  const set = new Set(loggedDates);
  const yesterday = shiftCalendarDate(validToday, -1);
  let cursor = set.has(validToday) ? validToday : set.has(yesterday) ? yesterday : "";
  if (!cursor) return 0;
  let streak = 0;
  while (set.has(cursor) && streak < STREAK_LOOKBACK_DAYS + 2) {
    streak += 1;
    cursor = shiftCalendarDate(cursor, -1);
  }
  return streak;
}

export async function toggleTaskD1(
  db: D1Database,
  userId: number,
  taskId: number,
  todayDate: string,
): Promise<ToggleTaskResult> {
  const validDate = validateTaskDate(todayDate);
  const row = await db
    .prepare("SELECT status FROM tasks WHERE id = ? AND user_id = ?")
    .bind(taskId, userId)
    .first<{ status: string }>();
  if (!row) return { found: false, status: "todo" };

  if (row.status === "done") {
    await db
      .prepare("UPDATE tasks SET status = 'todo', completed_date = NULL WHERE id = ? AND user_id = ?")
      .bind(taskId, userId)
      .run();
    return { found: true, status: "todo" };
  }
  await db
    .prepare("UPDATE tasks SET status = 'done', completed_date = ? WHERE id = ? AND user_id = ?")
    .bind(validDate, taskId, userId)
    .run();
  return { found: true, status: "done" };
}

export async function rolloverOverdueTasksD1(db: D1Database, userId: number, todayDate: string): Promise<number> {
  const validDate = validateTaskDate(todayDate);
  const res = await db
    .prepare(
      "UPDATE tasks SET due_date = ?, reminded_at = NULL WHERE user_id = ? AND status = 'todo' AND due_date IS NOT NULL AND due_date < ?",
    )
    .bind(validDate, userId, validDate)
    .run();
  return res.meta?.changes ?? 0;
}

export async function getTodayTasksSnapshotD1(
  db: D1Database,
  userId: number,
  todayDate: string,
): Promise<TodayTasksSnapshot> {
  const validDate = validateTaskDate(todayDate);
  const [tasksRes, overdueRow] = await Promise.all([
    db
      .prepare(
        `SELECT ${TASK_COLS} FROM tasks ` +
          "WHERE user_id = ? AND ((status = 'todo' AND (due_date IS NULL OR due_date = ?)) " +
          "OR (status = 'done' AND (completed_date = ? OR (completed_date IS NULL AND due_date = ?)))) " +
          "ORDER BY CASE status WHEN 'todo' THEN 0 ELSE 1 END, " +
          "CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, COALESCE(due_time, '99:99'), id ASC",
      )
      .bind(userId, validDate, validDate, validDate)
      .all<TaskRow>(),
    db
      .prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE user_id = ? AND status = 'todo' AND due_date IS NOT NULL AND due_date < ?")
      .bind(userId, validDate)
      .first<{ cnt: number }>(),
  ]);
  return {
    todayDate: validDate,
    tasks: (tasksRes.results ?? []).map(toTask),
    overdueCount: Number(overdueRow?.cnt ?? 0),
  };
}

export async function addHabitD1(
  db: D1Database,
  userId: number,
  title: string,
  nowIso = new Date().toISOString(),
): Promise<number> {
  const cleaned = title.trim().slice(0, MAX_HABIT_TITLE_LEN).trim();
  if (!cleaned) throw new Error("Название привычки не может быть пустым.");
  const res = await db
    .prepare("INSERT INTO habits (user_id, title, active, created_at) VALUES (?, ?, 1, ?)")
    .bind(userId, cleaned, toUtcIso(nowIso))
    .run();
  return Number(res.meta.last_row_id);
}

export async function listHabitsForDateD1(
  db: D1Database,
  userId: number,
  todayDate: string,
): Promise<HabitWithStatus[]> {
  const validToday = validateTaskDate(todayDate);
  const minDate = shiftCalendarDate(validToday, -STREAK_LOOKBACK_DAYS);
  const [habitsRes, logsRes] = await Promise.all([
    db
      .prepare("SELECT id, user_id, title, unit, default_value, created_at FROM habits WHERE user_id = ? AND active = 1 ORDER BY id ASC")
      .bind(userId)
      .all<HabitRow>(),
    db
      .prepare(
        "SELECT habit_id, local_date, value FROM habit_logs WHERE user_id = ? AND local_date <= ? AND local_date >= ?",
      )
      .bind(userId, validToday, minDate)
      .all<{ habit_id: number; local_date: string; value: number }>(),
  ]);

  const datesByHabit = new Map<number, string[]>();
  const todayValueByHabit = new Map<number, number>();
  for (const log of logsRes.results ?? []) {
    const arr = datesByHabit.get(log.habit_id);
    if (arr) arr.push(log.local_date);
    else datesByHabit.set(log.habit_id, [log.local_date]);
    if (log.local_date === validToday) {
      todayValueByHabit.set(log.habit_id, Number(log.value ?? 1));
    }
  }

  return (habitsRes.results ?? []).map((h) => {
    const dates = datesByHabit.get(h.id) ?? [];
    const todayValue = todayValueByHabit.get(h.id) ?? 0;
    return {
      id: h.id,
      userId: h.user_id,
      title: h.title,
      unit: h.unit ?? null,
      defaultValue: Math.max(1, Number(h.default_value ?? 1)),
      todayValue,
      doneToday: dates.includes(validToday),
      streak: computeHabitStreak(dates, validToday),
      createdAt: h.created_at,
    };
  });
}

export async function toggleHabitD1(
  db: D1Database,
  userId: number,
  habitId: number,
  todayDate: string,
  nowIso = new Date().toISOString(),
): Promise<ToggleHabitResult> {
  const validToday = validateTaskDate(todayDate);
  const owned = await db
    .prepare("SELECT default_value FROM habits WHERE id = ? AND user_id = ? AND active = 1")
    .bind(habitId, userId)
    .first<{ default_value: number }>();
  if (!owned) return { found: false, doneToday: false, streak: 0 };

  const existing = await db
    .prepare("SELECT 1 AS ok FROM habit_logs WHERE habit_id = ? AND user_id = ? AND local_date = ?")
    .bind(habitId, userId, validToday)
    .first<{ ok: number }>();

  if (existing) {
    await db
      .prepare("DELETE FROM habit_logs WHERE habit_id = ? AND user_id = ? AND local_date = ?")
      .bind(habitId, userId, validToday)
      .run();
  } else {
    const val = Math.max(1, Number(owned.default_value ?? 1));
    await db
      .prepare("INSERT OR IGNORE INTO habit_logs (habit_id, user_id, local_date, value, done_at) VALUES (?, ?, ?, ?, ?)")
      .bind(habitId, userId, validToday, val, toUtcIso(nowIso))
      .run();
  }

  const minDate = shiftCalendarDate(validToday, -STREAK_LOOKBACK_DAYS);
  const logsRes = await db
    .prepare(
      "SELECT local_date FROM habit_logs WHERE habit_id = ? AND user_id = ? AND local_date <= ? AND local_date >= ?",
    )
    .bind(habitId, userId, validToday, minDate)
    .all<{ local_date: string }>();
  const dates = (logsRes.results ?? []).map((r) => r.local_date);
  return {
    found: true,
    doneToday: !existing,
    streak: computeHabitStreak(dates, validToday),
  };
}

export async function deleteHabitD1(db: D1Database, userId: number, habitId: number): Promise<boolean> {
  const results = await db.batch([
    db.prepare("DELETE FROM habit_logs WHERE habit_id = ? AND user_id = ?").bind(habitId, userId),
    db.prepare("DELETE FROM habits WHERE id = ? AND user_id = ?").bind(habitId, userId),
  ]);
  return (results[1]?.meta?.changes ?? 0) > 0;
}
