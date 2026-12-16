import type { CheckinSlot, ConsolidationRecord, Storage, TaskRecord } from "../storage/models";
import { parseDigestTime, type LocalDateParts } from "./scheduleParse";

export interface CheckinSettings {
  readonly enabled: boolean;
  readonly morning: string;
  readonly midday: string;
  readonly evening: string;
}

export interface CheckinSettingsPatch {
  readonly enabled?: boolean;
  readonly morning?: string;
  readonly midday?: string;
  readonly evening?: string;
}

const SETTING_DIGEST_ENABLED = "digest_enabled";
const SETTING_DIGEST_TIME = "digest_time";
const SETTING_CHECKINS_ENABLED = "checkins_enabled";
const SETTING_CHECKIN_MORNING = "checkin_morning";
const SETTING_CHECKIN_MIDDAY = "checkin_midday";
const SETTING_CHECKIN_EVENING = "checkin_evening";
const DEFAULT_MIDDAY = "14:00";
const DEFAULT_EVENING = "21:00";
const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const pad2 = (n: number): string => String(n).padStart(2, "0");

function validateSlotTime(raw: string, label: string): string {
  const parsed = parseDigestTime(raw);
  if (parsed.timeHhmm === null || !HHMM_RE.test(parsed.timeHhmm)) {
    throw new Error(`Некорректное время для слота «${label}» (ожидается ЧЧ:ММ).`);
  }
  return parsed.timeHhmm;
}

export async function getCheckinSettings(
  storage: Storage,
  userId: number,
  defaultDigestTime: string,
): Promise<CheckinSettings> {
  const [rawCheckins, rawDigest, rawMorning, rawDigestTime, rawMidday, rawEvening] = await Promise.all([
    storage.getSetting(userId, SETTING_CHECKINS_ENABLED),
    storage.getSetting(userId, SETTING_DIGEST_ENABLED),
    storage.getSetting(userId, SETTING_CHECKIN_MORNING),
    storage.getSetting(userId, SETTING_DIGEST_TIME),
    storage.getSetting(userId, SETTING_CHECKIN_MIDDAY),
    storage.getSetting(userId, SETTING_CHECKIN_EVENING),
  ]);
  const enabled = rawCheckins !== null ? rawCheckins !== "0" : (rawDigest === null ? true : rawDigest !== "0");
  const morning = (rawMorning ?? "").trim() || (rawDigestTime ?? "").trim() || defaultDigestTime;
  const midday = (rawMidday ?? "").trim() || DEFAULT_MIDDAY;
  const evening = (rawEvening ?? "").trim() || DEFAULT_EVENING;
  return { enabled, morning, midday, evening };
}

export async function setCheckinSettings(
  storage: Storage,
  userId: number,
  defaultDigestTime: string,
  patch: CheckinSettingsPatch,
): Promise<CheckinSettings> {
  const cur = await getCheckinSettings(storage, userId, defaultDigestTime);
  const next: CheckinSettings = {
    enabled: patch.enabled ?? cur.enabled,
    morning: patch.morning !== undefined ? validateSlotTime(patch.morning, "утро") : cur.morning,
    midday: patch.midday !== undefined ? validateSlotTime(patch.midday, "день") : cur.midday,
    evening: patch.evening !== undefined ? validateSlotTime(patch.evening, "вечер") : cur.evening,
  };
  if (next.morning >= next.midday || next.midday >= next.evening) {
    throw new Error("Время чек-инов должно идти по порядку: утро < день < вечер.");
  }

  await Promise.all([
    storage.setSetting(userId, SETTING_CHECKINS_ENABLED, next.enabled ? "1" : "0"),
    storage.setSetting(userId, SETTING_DIGEST_ENABLED, next.enabled ? "1" : "0"),
    storage.setSetting(userId, SETTING_CHECKIN_MORNING, next.morning),
    storage.setSetting(userId, SETTING_DIGEST_TIME, next.morning),
    storage.setSetting(userId, SETTING_CHECKIN_MIDDAY, next.midday),
    storage.setSetting(userId, SETTING_CHECKIN_EVENING, next.evening),
  ]);
  return next;
}

/** Resolves the single active non-overlapping check-in slot for localHhmm (`morning < midday < evening`). */
export function resolveActiveCheckinSlot(localHhmm: string, settings: CheckinSettings): CheckinSlot | null {
  if (settings.morning < settings.midday && settings.midday < settings.evening) {
    if (localHhmm < settings.morning) return null;
    if (localHhmm < settings.midday) return "morning";
    if (localHhmm < settings.evening) return "midday";
    return "evening";
  }
  return localHhmm >= settings.morning ? "morning" : null;
}

export function buildCheckinPromptAndFallback(
  slot: CheckinSlot,
  local: LocalDateParts,
  todayTasks: readonly TaskRecord[],
  todayReminderLines: readonly string[],
  latestConsolidation: ConsolidationRecord | null,
): { prompt: string; fallback: string } {
  const dateRu = `${pad2(local.day)}.${pad2(local.month)}.${local.year}`;
  const taskLines = todayTasks
    .slice(0, 8)
    .map((t) => `- [${t.priority}] #${t.id} ${t.title}${t.dueTime ? ` (${t.dueTime})` : ""}`);
  const tasksText = taskLines.length > 0 ? taskLines.join("\n") : "- активных задач пока нет";
  const remsText = todayReminderLines.length > 0 ? todayReminderLines.join("\n") : "- напоминаний на сегодня нет";
  const learnLine = latestConsolidation ? `\nСамообучение (${latestConsolidation.localDate}): ${latestConsolidation.summary}.` : "";

  if (slot === "morning") {
    const fallback =
      `Доброе утро! (${dateRu})\n` +
      `Задачи:\n${tasksText}\n` +
      `Напоминания:\n${remsText}${learnLine}\n` +
      "Что главное поставим в план дня? Просто ответь текстом или голосом.";
    const prompt =
      `Напиши тёплое, структурное утреннее сообщение пользователю на русском (дата ${dateRu}). ` +
      "НЕ упоминай слэш-команды. Кратко покажи задачи и напоминания на сегодня, добавь строку самообучения (если есть) " +
      `и задай один короткий вопрос про приоритеты дня.\nЗадачи:\n${tasksText}\nНапоминания:\n${remsText}${learnLine}`;
    return { prompt, fallback };
  }

  if (slot === "midday") {
    const fallback =
      `Дневной чек-ин (${dateRu}) — проверяю прогресс.\n` +
      `Остались задачи:\n${tasksText}\n` +
      "Что уже удалось сделать или нужно скорректировать на вторую половину дня?";
    const prompt =
      `Напиши короткий дружелюбный дневной чек-ин на русском (${dateRu}, 2–4 предложения). ` +
      `НЕ упоминай слэш-команды. Напомни об оставшихся задачах и спроси о прогрессе.\nЗадачи:\n${tasksText}`;
    return { prompt, fallback };
  }

  const fallback =
    `Итоги дня (${dateRu}).\n` +
    `Незакрытые задачи:\n${tasksText}\n` +
    "Что важного получилось сделать сегодня и какие главные дела перенесём на завтра?";
  const prompt =
    `Напиши короткий вечерний чек-ин на русском (${dateRu}, 2–4 предложения). ` +
    `НЕ упоминай слэш-команды. Подведи мягкий итог дня по списку задач и спроси, что запланировать на завтра.\nЗадачи:\n${tasksText}`;
  return { prompt, fallback };
}
