"""Pure date, time, timezone, and reminder expression parsers."""

from __future__ import annotations

import re
from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_TZ_OFFSET_RE = re.compile(r"^(?:UTC|GMT)?\s*([+-]?\d{1,2})$", re.IGNORECASE)
_DIGEST_HHMM_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$", re.ASCII)


def resolve_zone(tz_name: str | None, fallback_tz: str) -> tuple[str, ZoneInfo]:
    """Resolve `tz_name` safely to `(iana_name, ZoneInfo)`, falling back to `fallback_tz`."""
    candidate = (tz_name or "").strip() or fallback_tz
    try:
        return candidate, ZoneInfo(candidate)
    except ZoneInfoNotFoundError:
        return fallback_tz, ZoneInfo(fallback_tz)
_DAILY_RE = re.compile(
    r"^(?:daily|каждый\s+день|ежедневно)\s+([01]?\d|2[0-3]):([0-5]\d)$",
    re.IGNORECASE,
)
_TOMORROW_RE = re.compile(
    r"^(?:tomorrow|завтра)\s+([01]?\d|2[0-3]):([0-5]\d)$",
    re.IGNORECASE,
)
_ISO_LOCAL_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})[T\s]+([01]?\d|2[0-3]):([0-5]\d)$",
    re.ASCII,
)
_HHMM_RE = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$", re.ASCII)
_REL_RE = re.compile(
    r"^(?:(?:in|через)\s+)?(\d+)\s*"
    r"(m|min|mins|minute|minutes|м|мин|минут|минуту|минуты|"
    r"h|hr|hrs|hour|hours|ч|час|часа|часов|"
    r"d|day|days|д|дн|день|дня|дней)$",
    re.IGNORECASE,
)
_SPACE_WHEN_RE = re.compile(
    r"^(?:"
    r"(?:daily|каждый\s+день|ежедневно|tomorrow|завтра)\s+(?:[01]?\d|2[0-3]):[0-5]\d"
    r"|(?:in|через)\s+\d+\s*[a-zа-яё]+"
    r"|\d+[mhdмчд]\b"
    r"|\d{4}-\d{2}-\d{2}[T\s]+(?:[01]?\d|2[0-3]):[0-5]\d"
    r"|(?:[01]?\d|2[0-3]):[0-5]\d"
    r")\s+(.+)$",
    re.IGNORECASE | re.DOTALL,
)
_MAX_REL_DAYS = 365


def parse_timezone_expr(expr: str) -> str:
    """Normalize user timezone string (`Europe/Moscow`, `MSK`, `UTC+3`) into an IANA name."""
    cleaned = expr.strip()
    if not cleaned:
        raise ValueError("Укажи часовой пояс, например `Europe/Moscow` или `UTC+3`.")
    if cleaned.lower() in {"msk", "мск"}:
        return "Europe/Moscow"
    if match := _TZ_OFFSET_RE.fullmatch(cleaned):
        offset = int(match.group(1))
        if not -12 <= offset <= 14:
            raise ValueError("Смещение часового пояса должно быть от -12 до +14.")
        if offset == 0:
            return "UTC"
        # POSIX Etc/GMT signs are inverted relative to ISO offsets.
        zone = f"Etc/GMT-{offset}" if offset > 0 else f"Etc/GMT+{abs(offset)}"
        ZoneInfo(zone)
        return zone
    try:
        ZoneInfo(cleaned)
    except ZoneInfoNotFoundError as exc:
        raise ValueError(
            f"Неизвестный часовой пояс `{cleaned}`. Пример: `Europe/Moscow` или `UTC+3`."
        ) from exc
    return cleaned


def parse_digest_time(expr: str) -> tuple[bool, str | None]:
    """Parse `/digest` argument into `(enabled, optional_hhmm)`."""
    cleaned = expr.strip()
    lowered = cleaned.lower()
    if lowered in {"off", "выкл", "0", "false"}:
        return False, None
    if lowered in {"on", "вкл", "1", "true"}:
        return True, None
    if _DIGEST_HHMM_RE.fullmatch(cleaned):
        return True, cleaned
    raise ValueError("Укажи время `HH:MM` (например `09:00`), `on` или `off`.")


def split_remind_args(raw: str) -> tuple[str, str]:
    """Split `/remind` arguments into `(when_expr, text)`."""
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError(
            "Использование: `/remind 15m | Позвонить` или `/remind daily 09:00 | Зарядка`."
        )
    if "|" in cleaned:
        when_part, text_part = cleaned.split("|", 1)
        when_clean, text_clean = when_part.strip(), text_part.strip()
        if not when_clean or not text_clean:
            raise ValueError("Укажи и время, и текст напоминания через `|`.")
        return when_clean, text_clean
    if match := _SPACE_WHEN_RE.match(cleaned):
        text_part = match.group(1).strip()
        when_part = cleaned[: match.start(1)].strip()
        if when_part and text_part:
            return when_part, text_part
    raise ValueError(
        "Не удалось отделить время от текста. Пример: `/remind 18:30 | Купить молоко`."
    )


def _rel_delta(amount: int, unit: str) -> timedelta:
    if amount <= 0:
        raise ValueError("Интервал должен быть больше нуля.")
    u = unit.lower()
    if u.startswith(("m", "м")):
        delta = timedelta(minutes=amount)
    elif u.startswith(("h", "ч")):
        delta = timedelta(hours=amount)
    else:
        delta = timedelta(days=amount)
    if delta > timedelta(days=_MAX_REL_DAYS):
        raise ValueError("Максимальный горизонт относительного напоминания — 365 дней.")
    return delta


def parse_reminder_when(
    when_expr: str, tz: ZoneInfo, now_utc: datetime
) -> tuple[datetime, str | None]:
    """Parse reminder schedule expression into `(run_at_utc, rrule_interval)`."""
    cleaned = " ".join(when_expr.strip().split())
    now_local = now_utc.astimezone(tz)
    if match := _DAILY_RE.fullmatch(cleaned):
        target = time(int(match.group(1)), int(match.group(2)))
        candidate = datetime.combine(now_local.date(), target, tzinfo=tz)
        if candidate <= now_local:
            candidate += timedelta(days=1)
        return candidate.astimezone(ZoneInfo("UTC")), "daily"
    if match := _REL_RE.fullmatch(cleaned):
        delta = _rel_delta(int(match.group(1)), match.group(2))
        return now_utc + delta, None
    if match := _TOMORROW_RE.fullmatch(cleaned):
        target = time(int(match.group(1)), int(match.group(2)))
        candidate = datetime.combine(now_local.date() + timedelta(days=1), target, tzinfo=tz)
        return candidate.astimezone(ZoneInfo("UTC")), None
    if match := _ISO_LOCAL_RE.fullmatch(cleaned):
        date_part = datetime.strptime(match.group(1), "%Y-%m-%d").date()
        candidate = datetime.combine(
            date_part, time(int(match.group(2)), int(match.group(3))), tzinfo=tz
        )
        run_utc = candidate.astimezone(ZoneInfo("UTC"))
        if run_utc <= now_utc:
            raise ValueError("Время напоминания уже в прошлом.")
        return run_utc, None
    if match := _HHMM_RE.fullmatch(cleaned):
        target = time(int(match.group(1)), int(match.group(2)))
        candidate = datetime.combine(now_local.date(), target, tzinfo=tz)
        if candidate <= now_local:
            candidate += timedelta(days=1)
        return candidate.astimezone(ZoneInfo("UTC")), None
    raise ValueError(
        "Неверный формат времени. Примеры: `in 15m`, `через 2 часа`, `18:30`, "
        "`завтра 09:00`, `2026-12-20 14:00`, `daily 09:00`."
    )


def advance_daily_run(run_at_utc: datetime, tz: ZoneInfo, now_utc: datetime) -> datetime:
    """Advance a daily reminder past `now_utc` while keeping local wall-clock hour/minute."""
    local_orig = run_at_utc.astimezone(tz)
    wall_time = local_orig.timetz().replace(tzinfo=None)
    day_cursor = local_orig.date() + timedelta(days=1)
    while True:
        candidate_utc = datetime.combine(day_cursor, wall_time, tzinfo=tz).astimezone(
            ZoneInfo("UTC")
        )
        if candidate_utc > now_utc:
            return candidate_utc
        day_cursor += timedelta(days=1)


def next_digest_utc(
    tz: ZoneInfo, digest_hhmm: str, now_utc: datetime, *, already_sent_today: bool
) -> datetime:
    """Compute next UTC wake timestamp for the user's daily morning digest."""
    hh, mm = (int(part) for part in digest_hhmm.split(":", 1))
    now_local = now_utc.astimezone(tz)
    target_date = now_local.date() + (timedelta(days=1) if already_sent_today else timedelta(0))
    return datetime.combine(target_date, time(hh, mm), tzinfo=tz).astimezone(ZoneInfo("UTC"))


def build_digest_prompts(
    local_date: datetime, today_lines: list[str]
) -> tuple[str, str]:
    """Build `(llm_prompt, plain_fallback)` pair for a user's morning digest."""
    items = "\n".join(today_lines) if today_lines else "- На сегодня напоминаний нет."
    fallback = f"Доброе утро! ({local_date.strftime('%d.%m.%Y')})\nПлан на сегодня:\n{items}"
    prompt = (
        f"Сформируй короткий бодрый утренний дайджест на русском на {local_date.date()}.\n"
        f"Напоминания на сегодня:\n{items}\nУложись в 4–6 предложений."
    )
    return prompt, fallback
