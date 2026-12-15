"""Schema DDL and row/datetime helpers for PostgresStorage."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from bot.storage.models import ReminderRecord

PG_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS messages (
    id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL,
    role TEXT NOT NULL, content TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS idx_messages_user_id ON messages (user_id, id DESC);
CREATE TABLE IF NOT EXISTS memories (
    id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL,
    category TEXT NOT NULL, content TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS idx_memories_user_id ON memories (user_id, id ASC);
CREATE TABLE IF NOT EXISTS settings (
    user_id BIGINT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (user_id, key));
CREATE TABLE IF NOT EXISTS reminders (
    id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, text TEXT NOT NULL,
    run_at_utc TIMESTAMPTZ NOT NULL, rrule_interval TEXT,
    sent_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders (sent_at, run_at_utc);
CREATE TABLE IF NOT EXISTS digest_log (
    user_id BIGINT NOT NULL, local_date TEXT NOT NULL, sent_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (user_id, local_date));
"""


def to_utc(dt: datetime) -> datetime:
    """Validate timezone awareness and normalize datetime to UTC."""
    if dt.tzinfo is None:
        raise ValueError("Datetime must be timezone-aware.")
    return dt.astimezone(UTC)


def ensure_utc(dt: datetime) -> datetime:
    """Ensure a database datetime is timezone-aware UTC."""
    return dt.astimezone(UTC) if dt.tzinfo is not None else dt.replace(tzinfo=UTC)


def affected_rows(tag: str) -> int:
    """Extract row count from asyncpg command completion tag (e.g. 'DELETE 2')."""
    tail = tag.rsplit(" ", 1)[-1]
    return int(tail) if tail.isdigit() else 0


def row_to_reminder(row: Any) -> ReminderRecord:
    """Map an `asyncpg.Record` from `reminders` into `ReminderRecord`."""
    iv = row["rrule_interval"]
    return ReminderRecord(
        int(row["id"]),
        int(row["user_id"]),
        str(row["text"]),
        ensure_utc(row["run_at_utc"]),
        str(iv) if iv is not None else None,
        ensure_utc(row["created_at"]),
    )
