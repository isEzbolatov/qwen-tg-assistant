"""Scheduler service for reminders, morning digests, and Neon CU-hour sleep protection."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

from bot.config import Config
from bot.llm.types import LLMError, LLMRouter
from bot.services import _schedule_parse as sp
from bot.storage.base import Storage
from bot.storage.models import ReminderRecord

logger = logging.getLogger(__name__)
Notifier = Callable[[int, str], Awaitable[None]]

_SETTING_TIMEZONE = "timezone"
_SETTING_DIGEST_ENABLED = "digest_enabled"
_SETTING_DIGEST_TIME = "digest_time"
_DB_SYNC_INTERVAL = timedelta(hours=6)
_MAX_REMINDER_TEXT_LEN = 500


@dataclass(frozen=True)
class DigestSettings:
    """Morning digest delivery preference for a user."""

    enabled: bool
    time_hhmm: str


class SchedulerService:
    """Coordinates reminders, digests, and RAM wake-cache to let Neon auto-suspend."""

    def __init__(self, storage: Storage, router: LLMRouter, config: Config) -> None:
        self._storage = storage
        self._router = router
        self._config = config
        self._lock = asyncio.Lock()
        self._next_wake_at_utc: datetime | None = None
        self._last_db_sync_utc: datetime | None = None
        self._cache_warmed = False

    @property
    def next_wake_at_utc(self) -> datetime | None:
        """Cached earliest UTC timestamp when DB inspection or delivery is next needed."""
        return self._next_wake_at_utc

    async def _user_zone(self, user_id: int) -> tuple[str, ZoneInfo]:
        saved = await self._storage.get_setting(user_id, _SETTING_TIMEZONE)
        return sp.resolve_zone(saved, self._config.default_timezone)

    async def get_timezone(self, user_id: int) -> str:
        """Return saved IANA timezone name or configured default."""
        return (await self._user_zone(user_id))[0]

    async def set_timezone(self, user_id: int, tz_expr: str) -> str:
        """Validate, persist timezone expression, and refresh wake cache."""
        normalized = sp.parse_timezone_expr(tz_expr)
        await self._storage.set_setting(user_id, _SETTING_TIMEZONE, normalized)
        async with self._lock:
            await self._recompute_next_wake_utc(datetime.now(UTC))
        return normalized

    async def get_digest_settings(self, user_id: int) -> DigestSettings:
        """Return user's morning digest enabled flag and `HH:MM` schedule."""
        raw_enabled = await self._storage.get_setting(user_id, _SETTING_DIGEST_ENABLED)
        raw_time = await self._storage.get_setting(user_id, _SETTING_DIGEST_TIME)
        enabled = True if raw_enabled is None else raw_enabled != "0"
        return DigestSettings(
            enabled=enabled, time_hhmm=(raw_time or "").strip() or self._config.default_digest_time
        )

    async def set_digest_settings(self, user_id: int, value: str) -> DigestSettings:
        """Update morning digest state/time and refresh wake cache."""
        enabled, hhmm = sp.parse_digest_time(value)
        await self._storage.set_setting(user_id, _SETTING_DIGEST_ENABLED, "1" if enabled else "0")
        if hhmm is not None:
            await self._storage.set_setting(user_id, _SETTING_DIGEST_TIME, hhmm)
        settings = await self.get_digest_settings(user_id)
        async with self._lock:
            await self._recompute_next_wake_utc(datetime.now(UTC))
        return settings

    async def schedule_reminder(
        self, user_id: int, when_expr: str, text: str, *, now_utc: datetime | None = None
    ) -> ReminderRecord:
        """Validate schedule expression, save reminder, and update RAM wake cache."""
        cleaned_text = text.strip()[:_MAX_REMINDER_TEXT_LEN]
        if not cleaned_text:
            raise ValueError("Текст напоминания не должен быть пустым.")
        now = (now_utc or datetime.now(UTC)).astimezone(UTC)
        _, tz = await self._user_zone(user_id)
        run_at_utc, rrule_interval = sp.parse_reminder_when(when_expr, tz, now)
        rem_id = await self._storage.add_reminder(user_id, cleaned_text, run_at_utc, rrule_interval)
        async with self._lock:
            if self._next_wake_at_utc is None or run_at_utc < self._next_wake_at_utc:
                self._next_wake_at_utc = run_at_utc
        return ReminderRecord(
            id=rem_id, user_id=user_id, text=cleaned_text,
            run_at_utc=run_at_utc, rrule_interval=rrule_interval, created_at=now,
        )

    async def schedule_reminder_from_command(
        self, user_id: int, raw_args: str, *, now_utc: datetime | None = None
    ) -> ReminderRecord:
        """Parse `/remind` command arguments and persist the reminder."""
        when_expr, text = sp.split_remind_args(raw_args)
        return await self.schedule_reminder(user_id, when_expr, text, now_utc=now_utc)

    async def list_reminders(self, user_id: int) -> list[ReminderRecord]:
        """List active reminders owned by `user_id`."""
        return await self._storage.list_reminders(user_id)

    async def delete_reminder(self, user_id: int, reminder_id: int) -> bool:
        """Delete user reminder and recompute wake cache if removed."""
        deleted = await self._storage.delete_reminder(user_id, reminder_id)
        if deleted:
            async with self._lock:
                await self._recompute_next_wake_utc(datetime.now(UTC))
        return deleted

    async def warm_cache(self, now_utc: datetime | None = None) -> datetime | None:
        """Load initial next-wake timestamp from DB on application startup."""
        now = (now_utc or datetime.now(UTC)).astimezone(UTC)
        async with self._lock:
            await self._recompute_next_wake_utc(now)
            return self._next_wake_at_utc

    async def _recompute_next_wake_utc(self, now_utc: datetime) -> None:
        candidates: list[datetime] = []
        if (next_rem := await self._storage.get_next_reminder_time()) is not None:
            candidates.append(next_rem.astimezone(UTC))
        for uid in sorted(self._config.allowed_user_ids):
            settings = await self.get_digest_settings(uid)
            if not settings.enabled:
                continue
            _, tz = await self._user_zone(uid)
            local_date = now_utc.astimezone(tz).date().isoformat()
            sent_today = await self._storage.has_digest_for_date(uid, local_date)
            candidates.append(
                sp.next_digest_utc(tz, settings.time_hhmm, now_utc, already_sent_today=sent_today)
            )
        self._next_wake_at_utc = min(candidates) if candidates else None
        self._last_db_sync_utc = now_utc
        self._cache_warmed = True

    async def _build_digest_text(self, user_id: int, tz: ZoneInfo, now_local: datetime) -> str:
        reminders = await self._storage.list_reminders(user_id)
        today_lines = [
            f"- {r.run_at_utc.astimezone(tz).strftime('%H:%M')} — {r.text}"
            for r in reminders
            if r.run_at_utc.astimezone(tz).date() == now_local.date()
        ]
        prompt, fallback = sp.build_digest_prompts(now_local, today_lines)
        try:
            resp = await self._router.chat(
                messages=[{"role": "user", "content": prompt}], disable_thinking=True
            )
            return resp.text.strip() or fallback
        except LLMError as exc:
            logger.warning("Digest LLM fallback used: %s", exc)
            return fallback

    async def _process_due_reminders(self, notifier: Notifier, now: datetime) -> int:
        sent = 0
        for rem in await self._storage.get_due_reminders(now):
            try:
                await notifier(rem.user_id, f"⏰ Напоминание: {rem.text}")
            except Exception as exc:
                logger.warning("Failed to deliver reminder #%s: %s", rem.id, exc)
                continue
            next_run: datetime | None = None
            if rem.rrule_interval == "daily":
                _, tz = await self._user_zone(rem.user_id)
                next_run = sp.advance_daily_run(rem.run_at_utc, tz, now)
            await self._storage.mark_reminder_sent(rem.id, next_run)
            sent += 1
        return sent

    async def _process_due_digests(self, notifier: Notifier, now: datetime) -> int:
        sent = 0
        for uid in sorted(self._config.allowed_user_ids):
            settings = await self.get_digest_settings(uid)
            if not settings.enabled:
                continue
            _, tz = await self._user_zone(uid)
            now_local = now.astimezone(tz)
            local_date = now_local.date().isoformat()
            if (
                now_local.strftime("%H:%M") < settings.time_hhmm
                or await self._storage.has_digest_for_date(uid, local_date)
            ):
                continue
            text = await self._build_digest_text(uid, tz, now_local)
            try:
                await notifier(uid, text)
            except Exception as exc:
                logger.warning("Failed to deliver digest for %s: %s", uid, exc)
                continue
            await self._storage.mark_digest_sent(uid, local_date)
            sent += 1
        return sent

    async def run_due_jobs(self, notifier: Notifier, now_utc: datetime | None = None) -> int:
        """Deliver due reminders and digests; zero SQL queries while Neon can stay asleep."""
        now = (now_utc or datetime.now(UTC)).astimezone(UTC)
        async with self._lock:
            sync_fresh = (
                self._cache_warmed
                and self._last_db_sync_utc is not None
                and (now - self._last_db_sync_utc) < _DB_SYNC_INTERVAL
            )
            if sync_fresh and (self._next_wake_at_utc is None or now < self._next_wake_at_utc):
                return 0
            try:
                rem_sent = await self._process_due_reminders(notifier, now)
                return rem_sent + await self._process_due_digests(notifier, now)
            finally:
                await self._recompute_next_wake_utc(now)
