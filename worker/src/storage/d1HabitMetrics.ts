import {
  STREAK_LOOKBACK_DAYS,
  computeHabitStreak,
  listHabitsForDateD1,
  shiftCalendarDate,
} from "./d1Habits";
import { toUtcIso, validateTaskDate } from "./d1Tasks";
import type { LogHabitResult, YearlySummarySnapshot } from "./models";

export const MAX_HABIT_VALUE = 10_000;

/** Logs or clears a numeric daily volume (0..10000; 0 unchecks today) and recomputes streak. */
export async function logHabitValueD1(
  db: D1Database,
  userId: number,
  habitId: number,
  todayDate: string,
  value: number,
  nowIso = new Date().toISOString(),
): Promise<LogHabitResult> {
  const validToday = validateTaskDate(todayDate);
  if (!Number.isInteger(value) || value < 0 || value > MAX_HABIT_VALUE) {
    throw new Error(`Некорректное значение (ожидается целое от 0 до ${MAX_HABIT_VALUE}).`);
  }

  const owned = await db
    .prepare("SELECT 1 AS ok FROM habits WHERE id = ? AND user_id = ? AND active = 1")
    .bind(habitId, userId)
    .first<{ ok: number }>();
  if (!owned) return { found: false, doneToday: false, todayValue: 0, streak: 0 };

  if (value === 0) {
    await db
      .prepare("DELETE FROM habit_logs WHERE habit_id = ? AND user_id = ? AND local_date = ?")
      .bind(habitId, userId, validToday)
      .run();
  } else {
    await db
      .prepare(
        "INSERT INTO habit_logs (habit_id, user_id, local_date, value, done_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(habit_id, local_date) DO UPDATE SET value = excluded.value, done_at = excluded.done_at",
      )
      .bind(habitId, userId, validToday, value, toUtcIso(nowIso))
      .run();
  }

  const minDate = shiftCalendarDate(validToday, -STREAK_LOOKBACK_DAYS);
  const logsRes = await db
    .prepare(
      "SELECT local_date FROM habit_logs WHERE habit_id = ? AND user_id = ? AND local_date <= ? AND local_date >= ?",
    )
    .bind(habitId, userId, validToday, minDate)
    .all<{ local_date: string }>();
  const streak = computeHabitStreak((logsRes.results ?? []).map((r) => r.local_date), validToday);
  return { found: true, doneToday: value > 0, todayValue: value, streak };
}

/** Aggregates cumulative yearly volume (`SUM(value)`) and current streak per active daily habit. */
export async function getYearlyHabitSummaryD1(
  db: D1Database,
  userId: number,
  year: number,
  todayDate: string,
): Promise<YearlySummarySnapshot> {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new Error("Некорректный год (ожидается 2000–2100).");
  }
  const validToday = validateTaskDate(todayDate);
  const startDate = `${year}-01-01`;
  const endDate = `${year}-12-31`;

  const [habits, sumsRes] = await Promise.all([
    listHabitsForDateD1(db, userId, validToday),
    db
      .prepare(
        "SELECT habit_id, COALESCE(SUM(value), 0) AS total " +
          "FROM habit_logs WHERE user_id = ? AND local_date >= ? AND local_date <= ? GROUP BY habit_id",
      )
      .bind(userId, startDate, endDate)
      .all<{ habit_id: number; total: number }>(),
  ]);

  const totals = new Map<number, number>();
  for (const row of sumsRes.results ?? []) {
    totals.set(row.habit_id, Number(row.total ?? 0));
  }

  return {
    year,
    todayDate: validToday,
    items: habits.map((h) => ({
      id: h.id,
      title: h.title,
      unit: h.unit,
      yearlyTotal: totals.get(h.id) ?? 0,
      streak: h.streak,
    })),
  };
}
