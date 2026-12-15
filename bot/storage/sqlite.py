"""Async SQLite storage implementation for local runs and automated tests."""

from __future__ import annotations

import asyncio
from datetime import datetime
from pathlib import Path
from typing import Any

import aiosqlite

from bot.storage._sqlite_helpers import (
    SQLITE_SCHEMA_SQL,
    from_iso,
    now_iso,
    row_to_reminder,
    to_utc_iso,
)
from bot.storage.models import (
    VALID_MEMORY_CATEGORIES,
    VALID_REMINDER_INTERVALS,
    ChatMessage,
    MemoryRecord,
    ReminderRecord,
)

_REM_COLS = "id, user_id, text, run_at_utc, rrule_interval, created_at"


class SQLiteStorage:
    """SQLite backend implementing `Storage` with single-connection locking."""

    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        self._lock = asyncio.Lock()
        self._conn: aiosqlite.Connection | None = None

    def _conn_or_raise(self) -> aiosqlite.Connection:
        if self._conn is None:
            raise RuntimeError("SQLiteStorage.init() must be called before querying.")
        return self._conn

    async def _exec(self, sql: str, params: tuple[Any, ...] = ()) -> int:
        async with self._lock:
            conn = self._conn_or_raise()
            cur = await conn.execute(sql, params)
            await conn.commit()
            return cur.rowcount

    async def _insert(self, sql: str, params: tuple[Any, ...] = ()) -> int:
        async with self._lock:
            conn = self._conn_or_raise()
            cur = await conn.execute(sql, params)
            await conn.commit()
            assert cur.lastrowid is not None
            return int(cur.lastrowid)

    async def _query(self, sql: str, params: tuple[Any, ...] = ()) -> list[aiosqlite.Row]:
        async with self._lock:
            cur = await self._conn_or_raise().execute(sql, params)
            return list(await cur.fetchall())

    async def init(self) -> None:
        """Open SQLite connection and initialize schema."""
        async with self._lock:
            if self._conn is not None:
                return
            if self.db_path != ":memory:":
                Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
            conn = await aiosqlite.connect(self.db_path, timeout=10.0)
            try:
                conn.row_factory = aiosqlite.Row
                if self.db_path != ":memory:":
                    await conn.execute("PRAGMA journal_mode=WAL")
                await conn.executescript(SQLITE_SCHEMA_SQL)
                await conn.commit()
            except Exception:
                await conn.close()
                raise
            self._conn = conn

    async def close(self) -> None:
        """Close the underlying SQLite connection."""
        async with self._lock:
            if self._conn is not None:
                await self._conn.close()
                self._conn = None

    async def add_message(self, user_id: int, role: str, content: str) -> None:
        """Append a chat message to user history."""
        sql = "INSERT INTO messages (user_id, role, content, created_at) VALUES (?, ?, ?, ?)"
        await self._insert(sql, (user_id, role, content, now_iso()))

    async def get_recent_messages(self, user_id: int, limit: int) -> list[ChatMessage]:
        """Return up to `limit` latest messages in chronological order."""
        if limit <= 0:
            return []
        q = ("SELECT id, user_id, role, content, created_at FROM messages "
             "WHERE user_id = ? ORDER BY id DESC LIMIT ?")
        return [
            ChatMessage(int(r["id"]), int(r["user_id"]), str(r["role"]), str(r["content"]),
                        from_iso(str(r["created_at"])))
            for r in reversed(await self._query(q, (user_id, limit)))
        ]

    async def clear_messages(self, user_id: int) -> int:
        """Delete short-term dialog history for a user."""
        return await self._exec("DELETE FROM messages WHERE user_id = ?", (user_id,))

    async def add_memory(self, user_id: int, category: str, content: str) -> int:
        """Insert a long-term memory entry unless a case-insensitive duplicate exists."""
        if category not in VALID_MEMORY_CATEGORIES:
            raise ValueError(f"Unsupported memory category: {category!r}")
        cleaned = content.strip()
        if not cleaned:
            raise ValueError("Memory content cannot be empty.")
        folded = cleaned.casefold()
        async with self._lock:
            conn = self._conn_or_raise()
            cur = await conn.execute("SELECT id, content FROM memories WHERE user_id=?", (user_id,))
            for row in await cur.fetchall():
                if str(row["content"]).casefold() == folded:
                    return int(row["id"])
            ins = await conn.execute(
                "INSERT INTO memories (user_id, category, content, created_at) VALUES (?,?,?,?)",
                (user_id, category, cleaned, now_iso()),
            )
            await conn.commit()
            assert ins.lastrowid is not None
            return int(ins.lastrowid)

    async def list_memories(self, user_id: int) -> list[MemoryRecord]:
        """Return all persisted memories for a user ordered by id."""
        q = ("SELECT id, user_id, category, content, created_at "
             "FROM memories WHERE user_id = ? ORDER BY id ASC")
        return [
            MemoryRecord(int(r["id"]), int(r["user_id"]), str(r["category"]), str(r["content"]),
                         from_iso(str(r["created_at"])))
            for r in await self._query(q, (user_id,))
        ]

    async def delete_memory(self, user_id: int, memory_id: int) -> bool:
        """Delete one memory record owned by `user_id`."""
        return await self._exec(
            "DELETE FROM memories WHERE id = ? AND user_id = ?", (memory_id, user_id)
        ) > 0

    async def clear_memories(self, user_id: int) -> int:
        """Remove all memory entries for `user_id`."""
        return await self._exec("DELETE FROM memories WHERE user_id = ?", (user_id,))

    async def get_setting(self, user_id: int, key: str) -> str | None:
        """Fetch a user setting value by key."""
        rows = await self._query(
            "SELECT value FROM settings WHERE user_id = ? AND key = ?", (user_id, key)
        )
        return str(rows[0]["value"]) if rows else None

    async def set_setting(self, user_id: int, key: str, value: str) -> None:
        """Upsert a user setting value."""
        sql = (
            "INSERT INTO settings (user_id, key, value) VALUES (?, ?, ?) "
            "ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value"
        )
        await self._exec(sql, (user_id, key, value))

    async def add_reminder(
        self, user_id: int, text: str, run_at_utc: datetime, rrule_interval: str | None = None
    ) -> int:
        """Create an active reminder scheduled for `run_at_utc`."""
        if rrule_interval is not None and rrule_interval not in VALID_REMINDER_INTERVALS:
            raise ValueError(f"Unsupported reminder interval: {rrule_interval!r}")
        cleaned = text.strip()
        if not cleaned:
            raise ValueError("Reminder text cannot be empty.")
        sql = ("INSERT INTO reminders (user_id, text, run_at_utc, rrule_interval, created_at) "
               "VALUES (?, ?, ?, ?, ?)")
        return await self._insert(
            sql, (user_id, cleaned, to_utc_iso(run_at_utc), rrule_interval, now_iso())
        )

    async def list_reminders(self, user_id: int) -> list[ReminderRecord]:
        """List unsent reminders for `user_id` sorted chronologically."""
        q = (f"SELECT {_REM_COLS} FROM reminders "
             "WHERE user_id = ? AND sent_at IS NULL ORDER BY run_at_utc ASC, id ASC")
        return [row_to_reminder(r) for r in await self._query(q, (user_id,))]

    async def delete_reminder(self, user_id: int, reminder_id: int) -> bool:
        """Delete a reminder owned by `user_id`."""
        return await self._exec(
            "DELETE FROM reminders WHERE id = ? AND user_id = ?", (reminder_id, user_id)
        ) > 0

    async def get_due_reminders(self, now_utc: datetime) -> list[ReminderRecord]:
        """Return unsent reminders due at or before `now_utc`."""
        q = (f"SELECT {_REM_COLS} FROM reminders "
             "WHERE sent_at IS NULL AND run_at_utc <= ? ORDER BY run_at_utc ASC, id ASC")
        return [row_to_reminder(r) for r in await self._query(q, (to_utc_iso(now_utc),))]

    async def mark_reminder_sent(self, reminder_id: int, next_run_at_utc: datetime | None) -> None:
        """Mark a one-time reminder sent or reschedule a recurring one."""
        if next_run_at_utc is None:
            await self._exec("UPDATE reminders SET sent_at=? WHERE id=?", (now_iso(), reminder_id))
            return
        await self._exec(
            "UPDATE reminders SET run_at_utc = ? WHERE id = ?",
            (to_utc_iso(next_run_at_utc), reminder_id),
        )

    async def get_next_reminder_time(self) -> datetime | None:
        """Return the earliest scheduled `run_at_utc` among unsent reminders."""
        q = "SELECT MIN(run_at_utc) AS next_ts FROM reminders WHERE sent_at IS NULL"
        rows = await self._query(q)
        return from_iso(str(rows[0]["next_ts"])) if rows and rows[0]["next_ts"] else None

    async def has_digest_for_date(self, user_id: int, local_date: str) -> bool:
        """Check whether daily digest was already sent for `local_date` (YYYY-MM-DD)."""
        q = "SELECT 1 FROM digest_log WHERE user_id = ? AND local_date = ?"
        return bool(await self._query(q, (user_id, local_date)))

    async def mark_digest_sent(self, user_id: int, local_date: str) -> None:
        """Record idempotently that daily digest was delivered for `local_date`."""
        sql = "INSERT OR IGNORE INTO digest_log (user_id, local_date, sent_at) VALUES (?, ?, ?)"
        await self._exec(sql, (user_id, local_date, now_iso()))
