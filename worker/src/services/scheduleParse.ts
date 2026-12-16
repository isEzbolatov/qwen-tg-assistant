import type { ReminderInterval } from "../storage/models";

export interface LocalDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const MAX_REL_DAYS = 365;
const DAY_MS = 86_400_000;
const TZ_OFFSET_RE = /^(?:UTC|GMT)?\s*([+-]?\d{1,2})$/i;
const DIGEST_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAILY_RE = /^(?:daily|каждый\s+день|ежедневно)\s+([01]?\d|2[0-3]):([0-5]\d)$/i;
const TOMORROW_RE = /^(?:tomorrow|завтра)\s+([01]?\d|2[0-3]):([0-5]\d)$/i;
const ISO_LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})[T\s]+([01]?\d|2[0-3]):([0-5]\d)$/;
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const REL_RE =
  /^(?:(?:in|через)\s+)?(\d+)\s*(minutes|minute|mins|min|m|минут|минуту|минуты|мин|м|hours|hour|hrs|hr|h|часов|часа|час|ч|days|day|d|дней|день|дня|дн|д)$/i;
const SPACE_WHEN_RE = new RegExp(
  "^(?:" +
    "(?:daily|каждый\\s+день|ежедневно|tomorrow|завтра)\\s+(?:[01]?\\d|2[0-3]):[0-5]\\d" +
    "|(?:in|через)\\s+\\d+\\s*[a-zа-яё]+" +
    "|\\d+(?:minutes|minute|mins|min|минут|минуту|минуты|мин|hours|hour|hrs|hr|часов|часа|час|days|day|дней|день|дня|дн|[mhdмчд])" +
    "|\\d{4}-\\d{2}-\\d{2}[T\\s]+(?:[01]?\\d|2[0-3]):[0-5]\\d" +
    "|(?:[01]?\\d|2[0-3]):[0-5]\\d" +
    ")\\s+([\\s\\S]+)$",
  "i",
);

const pad2 = (n: number): string => String(n).padStart(2, "0");

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** Formats a UTC instant into local wall-clock parts using en-US h23 to prevent "24" at midnight. */
export function getLocalParts(utcDate: Date, timeZone: string): LocalDateParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const vals: Record<string, number> = {};
  for (const part of fmt.formatToParts(utcDate)) {
    if (part.type !== "literal") vals[part.type] = Number(part.value);
  }
  const hour = vals.hour ?? 0;
  return {
    year: vals.year ?? 1970,
    month: vals.month ?? 1,
    day: vals.day ?? 1,
    hour: hour === 24 ? 0 : hour,
    minute: vals.minute ?? 0,
    second: vals.second ?? 0,
  };
}

function validateCalendarDate(year: number, month: number, day: number): void {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw new Error("Некорректная календарная дата.");
  }
}

function addDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const floored = Math.floor(utcMs / 1000) * 1000;
  const p = getLocalParts(new Date(floored), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - floored;
}

function localWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  validateCalendarDate(year, month, day);
  const wallMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  const pass1 = wallMs - zoneOffsetMs(wallMs, timeZone);
  const pass2 = wallMs - zoneOffsetMs(pass1, timeZone);
  return new Date(pass2);
}

export function parseTimezoneExpr(expr: string): string {
  const cleaned = expr.trim();
  if (!cleaned) throw new Error("Укажи часовой пояс, например `Europe/Moscow` или `UTC+3`.");
  const lower = cleaned.toLowerCase();
  if (lower === "msk" || lower === "мск") return "Europe/Moscow";
  const match = TZ_OFFSET_RE.exec(cleaned);
  if (match) {
    const offset = Number(match[1]);
    if (!Number.isInteger(offset) || offset < -12 || offset > 14) {
      throw new Error("Смещение часового пояса должно быть от -12 до +14.");
    }
    if (offset === 0) return "UTC";
    const zone = offset > 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${Math.abs(offset)}`;
    if (!isValidTimeZone(zone)) throw new Error(`Неподдерживаемый часовой пояс: ${cleaned.slice(0, 64)}.`);
    return zone;
  }
  if (!isValidTimeZone(cleaned)) {
    throw new Error(`Неизвестный часовой пояс \`${cleaned.slice(0, 64)}\`. Пример: \`Europe/Moscow\` или \`UTC+3\`.`);
  }
  return cleaned;
}

export function resolveZone(tzName: string | null | undefined, fallbackTz: string): string {
  const candidate = (tzName ?? "").trim();
  if (candidate && isValidTimeZone(candidate)) return candidate;
  return isValidTimeZone(fallbackTz) ? fallbackTz : "UTC";
}

export function parseDigestTime(expr: string): { enabled: boolean; timeHhmm: string | null } {
  const cleaned = expr.trim();
  const lowered = cleaned.toLowerCase();
  if (lowered === "off" || lowered === "выкл" || lowered === "0" || lowered === "false") {
    return { enabled: false, timeHhmm: null };
  }
  if (lowered === "on" || lowered === "вкл" || lowered === "1" || lowered === "true") {
    return { enabled: true, timeHhmm: null };
  }
  if (DIGEST_HHMM_RE.test(cleaned)) return { enabled: true, timeHhmm: cleaned };
  throw new Error("Укажи время `HH:MM` (например `09:00`), `on` или `off`.");
}

export function splitRemindArgs(raw: string): { whenExpr: string; text: string } {
  const cleaned = raw.trim();
  if (!cleaned) {
    throw new Error("Использование: `/remind 15m | Позвонить` или `/remind daily 09:00 | Зарядка`.");
  }
  const pipeIdx = cleaned.indexOf("|");
  if (pipeIdx !== -1) {
    const whenExpr = cleaned.slice(0, pipeIdx).trim();
    const text = cleaned.slice(pipeIdx + 1).trim();
    if (!whenExpr || !text) throw new Error("Укажи и время, и текст напоминания через `|`.");
    return { whenExpr, text };
  }
  const match = SPACE_WHEN_RE.exec(cleaned);
  if (match && match[1]) {
    const text = match[1].trim();
    const whenExpr = cleaned.slice(0, cleaned.length - match[1].length).trim();
    if (whenExpr && text) return { whenExpr, text };
  }
  throw new Error("Не удалось отделить время от текста. Пример: `/remind 18:30 | Купить молоко`.");
}

function relativeOffsetMs(amount: number, unit: string): number {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Интервал должен быть больше нуля.");
  const u = unit.toLowerCase();
  const ms = u.startsWith("m") || u.startsWith("м")
    ? amount * 60_000
    : u.startsWith("h") || u.startsWith("ч")
      ? amount * 3_600_000
      : amount * DAY_MS;
  if (ms > MAX_REL_DAYS * DAY_MS) {
    throw new Error("Максимальный горизонт относительного напоминания — 365 дней.");
  }
  return ms;
}

function todayOrTomorrowUtc(
  nowLocal: LocalDateParts,
  hh: number,
  mm: number,
  timeZone: string,
  nowUtc: Date,
): Date {
  const runAt = localWallTimeToUtc(nowLocal.year, nowLocal.month, nowLocal.day, hh, mm, timeZone);
  if (runAt.getTime() > nowUtc.getTime()) return runAt;
  const next = addDays(nowLocal.year, nowLocal.month, nowLocal.day, 1);
  return localWallTimeToUtc(next.year, next.month, next.day, hh, mm, timeZone);
}

export function parseReminderWhen(
  whenExpr: string,
  timeZone: string,
  nowUtc: Date,
): { runAtUtc: Date; rruleInterval: ReminderInterval | null } {
  const cleaned = whenExpr.trim().replace(/\s+/g, " ");
  const nowLocal = getLocalParts(nowUtc, timeZone);

  const daily = DAILY_RE.exec(cleaned);
  if (daily) {
    return {
      runAtUtc: todayOrTomorrowUtc(nowLocal, Number(daily[1]), Number(daily[2]), timeZone, nowUtc),
      rruleInterval: "daily",
    };
  }

  const rel = REL_RE.exec(cleaned);
  if (rel && rel[1] && rel[2]) {
    return { runAtUtc: new Date(nowUtc.getTime() + relativeOffsetMs(Number(rel[1]), rel[2])), rruleInterval: null };
  }

  const tomorrow = TOMORROW_RE.exec(cleaned);
  if (tomorrow) {
    const next = addDays(nowLocal.year, nowLocal.month, nowLocal.day, 1);
    return {
      runAtUtc: localWallTimeToUtc(next.year, next.month, next.day, Number(tomorrow[1]), Number(tomorrow[2]), timeZone),
      rruleInterval: null,
    };
  }

  const iso = ISO_LOCAL_RE.exec(cleaned);
  if (iso) {
    const runAt = localWallTimeToUtc(Number(iso[1]), Number(iso[2]), Number(iso[3]), Number(iso[4]), Number(iso[5]), timeZone);
    if (runAt.getTime() <= nowUtc.getTime()) throw new Error("Время напоминания уже в прошлом.");
    return { runAtUtc: runAt, rruleInterval: null };
  }

  const hhmm = HHMM_RE.exec(cleaned);
  if (hhmm) {
    return {
      runAtUtc: todayOrTomorrowUtc(nowLocal, Number(hhmm[1]), Number(hhmm[2]), timeZone, nowUtc),
      rruleInterval: null,
    };
  }

  throw new Error(
    "Неверный формат времени. Примеры: `in 15m`, `через 2 часа`, `18:30`, `завтра 09:00`, `2026-12-20 14:00`, `daily 09:00`.",
  );
}

export function advanceDailyRun(runAtUtc: Date | string, timeZone: string, nowUtc: Date): Date {
  const origDate = typeof runAtUtc === "string" ? new Date(runAtUtc) : runAtUtc;
  const origLocal = getLocalParts(origDate, timeZone);
  const nowLocal = getLocalParts(nowUtc, timeZone);
  const nextOrig = addDays(origLocal.year, origLocal.month, origLocal.day, 1);
  const prevNow = addDays(nowLocal.year, nowLocal.month, nowLocal.day, -1);
  let cursor =
    Date.UTC(prevNow.year, prevNow.month - 1, prevNow.day) > Date.UTC(nextOrig.year, nextOrig.month - 1, nextOrig.day)
      ? prevNow
      : nextOrig;

  for (let i = 0; i < 4; i += 1) {
    const candidate = localWallTimeToUtc(cursor.year, cursor.month, cursor.day, origLocal.hour, origLocal.minute, timeZone);
    if (candidate.getTime() > nowUtc.getTime()) return candidate;
    cursor = addDays(cursor.year, cursor.month, cursor.day, 1);
  }
  return new Date(nowUtc.getTime() + DAY_MS);
}

export function formatLocalDateTime(utcDate: Date | string, timeZone: string): string {
  const p = getLocalParts(typeof utcDate === "string" ? new Date(utcDate) : utcDate, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

export function nextDigestUtc(timeZone: string, digestHhmm: string, nowUtc: Date, alreadySentToday: boolean): Date {
  const [hh, mm] = digestHhmm.split(":").map((part) => Number(part));
  const p = getLocalParts(nowUtc, timeZone);
  const target = alreadySentToday ? addDays(p.year, p.month, p.day, 1) : { year: p.year, month: p.month, day: p.day };
  return localWallTimeToUtc(target.year, target.month, target.day, hh ?? 9, mm ?? 0, timeZone);
}

export function buildDigestPrompts(
  localParts: LocalDateParts,
  todayLines: readonly string[],
): { prompt: string; fallback: string } {
  const dateRu = `${pad2(localParts.day)}.${pad2(localParts.month)}.${localParts.year}`;
  const dateIso = `${localParts.year}-${pad2(localParts.month)}-${pad2(localParts.day)}`;
  const items = todayLines.length > 0 ? todayLines.join("\n") : "- На сегодня напоминаний нет.";
  return {
    fallback: `Доброе утро! (${dateRu})\nПлан на сегодня:\n${items}`,
    prompt:
      `Сформируй короткий бодрый утренний дайджест на русском на ${dateIso}.\n` +
      `Напоминания на сегодня:\n${items}\nУложись в 4–6 предложений.`,
  };
}
