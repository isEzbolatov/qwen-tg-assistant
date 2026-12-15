"""Unit tests for configuration validation and SQLite storage."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from bot.config import load_config
from bot.storage import SQLiteStorage, Storage


def _clear_bot_env(monkeypatch: pytest.MonkeyPatch) -> None:
    keys = [
        "TELEGRAM_BOT_TOKEN", "ALLOWED_USER_IDS", "DEV_ALLOW_SETUP", "BOT_MODE",
        "WEBHOOK_BASE_URL", "WEBHOOK_PATH", "WEBHOOK_SECRET", "TICK_SECRET", "PORT",
        "DATABASE_URL", "SQLITE_PATH", "NVIDIA_API_KEY", "GROQ_API_KEY",
        "OPENROUTER_API_KEY", "DEFAULT_MODEL", "MAX_HISTORY_MESSAGES", "AUTO_LEARN",
        "DEFAULT_TIMEZONE", "DEFAULT_DIGEST_TIME",
    ]
    for key in keys:
        monkeypatch.delenv(key, raising=False)


def test_load_config_polling_and_missing_env(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _clear_bot_env(monkeypatch)
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:test-token")
    with pytest.raises(ValueError, match="ALLOWED_USER_IDS"):
        load_config(env_path=tmp_path / "missing.env")

    monkeypatch.setenv("DEV_ALLOW_SETUP", "true")
    cfg = load_config(load_env_file=False)
    assert cfg.bot_mode == "polling"
    assert cfg.dev_allow_setup is True
    assert cfg.allowed_user_ids == frozenset()


def test_load_config_webhook_fail_closed_and_secrets(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_bot_env(monkeypatch)
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:test-token")
    monkeypatch.setenv("BOT_MODE", "webhook")
    monkeypatch.setenv("DEV_ALLOW_SETUP", "true")
    monkeypatch.setenv("WEBHOOK_BASE_URL", "https://bot.example.com/")
    monkeypatch.setenv("WEBHOOK_SECRET", "valid_Secret-99")
    monkeypatch.setenv("TICK_SECRET", "tick-secret")

    with pytest.raises(ValueError, match="ALLOWED_USER_IDS"):
        load_config(load_env_file=False)

    monkeypatch.setenv("ALLOWED_USER_IDS", "111, 222")
    monkeypatch.setenv("TICK_SECRET", "")
    with pytest.raises(ValueError, match="TICK_SECRET"):
        load_config(load_env_file=False)

    monkeypatch.setenv("TICK_SECRET", "tick-secret")
    for bad_url in ("http://insecure.example.com/", "https://"):
        monkeypatch.setenv("WEBHOOK_BASE_URL", bad_url)
        with pytest.raises(ValueError, match="https://"):
            load_config(load_env_file=False)

    monkeypatch.setenv("WEBHOOK_BASE_URL", "https://bot.example.com/")
    monkeypatch.setenv("WEBHOOK_SECRET", "bad+secret=")
    with pytest.raises(ValueError, match="WEBHOOK_SECRET"):
        load_config(load_env_file=False)

    monkeypatch.setenv("WEBHOOK_SECRET", "valid_Secret-99")
    cfg = load_config(load_env_file=False)
    assert cfg.webhook_base_url == "https://bot.example.com"
    assert cfg.allowed_user_ids == frozenset({111, 222})


def test_load_config_validates_timezone_and_digest_time(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_bot_env(monkeypatch)
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:test-token")
    monkeypatch.setenv("ALLOWED_USER_IDS", "42")
    monkeypatch.setenv("DEFAULT_TIMEZONE", "Invalid/Zone")
    with pytest.raises(ValueError, match="DEFAULT_TIMEZONE"):
        load_config(load_env_file=False)

    monkeypatch.setenv("DEFAULT_TIMEZONE", "Europe/Moscow")
    for bad_time in ("25:99", "٠٩:٠٠"):
        monkeypatch.setenv("DEFAULT_DIGEST_TIME", bad_time)
        with pytest.raises(ValueError, match="DEFAULT_DIGEST_TIME"):
            load_config(load_env_file=False)


async def test_sqlite_messages_memories_and_settings(tmp_path: Path) -> None:
    db: Storage = SQLiteStorage(str(tmp_path / "assistant.db"))
    await db.init()
    try:
        await db.add_message(1, "user", "hello")
        await db.add_message(1, "assistant", "hi")
        await db.add_message(2, "user", "other")

        recent = await db.get_recent_messages(1, 10)
        assert [m.content for m in recent] == ["hello", "hi"]
        assert await db.clear_messages(1) == 2
        assert await db.get_recent_messages(1, 10) == []
        assert len(await db.get_recent_messages(2, 10)) == 1

        mem_id = await db.add_memory(1, "rule", "Отвечай кратко")
        dup_id = await db.add_memory(1, "rule", "отвечай кратко")
        assert dup_id == mem_id
        assert len(await db.list_memories(1)) == 1
        assert await db.delete_memory(2, mem_id) is False
        assert await db.delete_memory(1, mem_id) is True

        await db.set_setting(1, "tz", "Europe/Moscow")
        await db.set_setting(1, "tz", "UTC")
        assert await db.get_setting(1, "tz") == "UTC"
        assert await db.get_setting(2, "tz") is None
    finally:
        await db.close()


async def test_sqlite_reminders_and_digest_idempotency() -> None:
    db: Storage = SQLiteStorage(":memory:")
    await db.init()
    try:
        now = datetime(2026, 12, 15, 10, 0, tzinfo=UTC)
        r1 = await db.add_reminder(1, "Позвонить", now - timedelta(minutes=1))
        r2 = await db.add_reminder(1, "Зарядка", now + timedelta(minutes=5), rrule_interval="daily")

        assert await db.get_next_reminder_time() == now - timedelta(minutes=1)
        due = await db.get_due_reminders(now)
        assert [r.id for r in due] == [r1]

        await db.mark_reminder_sent(r1, None)
        assert await db.get_due_reminders(now) == []
        assert [r.id for r in await db.list_reminders(1)] == [r2]

        next_daily = now + timedelta(days=1, minutes=5)
        await db.mark_reminder_sent(r2, next_daily)
        assert await db.get_next_reminder_time() == next_daily

        assert await db.has_digest_for_date(1, "2026-12-15") is False
        await db.mark_digest_sent(1, "2026-12-15")
        await db.mark_digest_sent(1, "2026-12-15")
        assert await db.has_digest_for_date(1, "2026-12-15") is True
    finally:
        await db.close()
