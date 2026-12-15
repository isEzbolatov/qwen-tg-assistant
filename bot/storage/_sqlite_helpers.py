"""Schema DDL and datetime/row conversion helpers for SQLiteStorage."""

from __future__ import annotations

from datetime import UTC, datetime

import aiosqlite

from bot.storage.models import ReminderRecord

SQLITE_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_messages_user_id ON messages (user_id, id DESC);
CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    category TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_memories_user_id ON memories (user_id, id ASC);
CREATE TABLE IF NOT EXISTS settings (
    user_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (user_id, key));
CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, text TEXT NOT NULL,
    run_at_utc TEXT NOT NULL, rrule_interval TEXT, sent_at TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders (sent_at, run_at_utc);
CREATE TABLE IF NOT EXISTS digest_log (
    user_id INTEGER NOT NULL, local_date TEXT NOT NULL, sent_at TEXT NOT NULL,
    PRIMARY KEY (user_id, local_date));
"""


def now_iso() -> str:
    """Return current UTC timestamp in ISO-8601 format."""
    return datetime.now(UTC).isoformat()


def to_utc_iso(dt: datetime) -> str:
    """Convert timezone-aware datetime to normalized UTC ISO-8601 string."""
    if dt.tzinfo is None:
        raise ValueError("Datetime must be timezone-aware.")
    return dt.astimezone(UTC).isoformat()


def from_iso(raw: str) -> datetime:
    """Parse ISO-8601 string into timezone-aware UTC datetime."""
    parsed = datetime.fromisoformat(raw)
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def row_to_reminder(row: aiosqlite.Row) -> ReminderRecord:
    """Map an `aiosqlite.Row` from `reminders` table into `ReminderRecord`."""
    iv = row["rrule_interval"]
    return ReminderRecord(
        int(row["id"]),
        int(row["user_id"]),
        str(row["text"]),
        from_iso(str(row["run_at_utc"])),
        str(iv) if iv is not None else None,
        from_iso(str(row["created_at"])),
    )
