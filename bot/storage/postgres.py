"""Async PostgreSQL (Neon) storage implementation using `asyncpg`."""

from __future__ import annotations

import ssl
from datetime import UTC, datetime
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import asyncpg

from bot.storage._pg_helpers import (
    PG_SCHEMA_SQL,
    affected_rows,
    ensure_utc,
    row_to_reminder,
    to_utc,
)
from bot.storage.models import (
    VALID_MEMORY_CATEGORIES,
    VALID_REMINDER_INTERVALS,
    ChatMessage,
    MemoryRecord,
    ReminderRecord,
)

_REM_COLS = "id, user_id, text, run_at_utc, rrule_interval, created_at"
_STRIP_PARAMS = frozenset({
    "channel_binding", "sslmode", "sslrootcert", "sslcert", "sslkey",
    "connect_timeout", "gssencmode", "requiressl",
})


def sanitize_postgres_dsn(raw_dsn: str) -> tuple[str, ssl.SSLContext | bool | None]:
    """Strip unsupported libpq params (e.g. `channel_binding`) and build SSL option."""
    parsed = urlsplit(raw_dsn.strip())
    if parsed.scheme not in {"postgres", "postgresql"} or not parsed.hostname:
        raise ValueError("Invalid PostgreSQL DSN format.")
    sslmode = ""
    kept: list[tuple[str, str]] = []
    for k, v in parse_qsl(parsed.query, keep_blank_values=True):
        kl = k.lower()
        if kl == "sslmode":
            sslmode = v.strip().lower()
        if kl not in _STRIP_PARAMS:
            kept.append((k, v))
    host = parsed.hostname.lower()
    ssl_opt: ssl.SSLContext | bool | None
    if sslmode == "disable":
        ssl_opt = False
    elif sslmode in {"require", "verify-ca", "verify-full"} or host.endswith(".neon.tech"):
        ssl_opt = ssl.create_default_context()
    else:
        ssl_opt = None
    clean_dsn = urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urlencode(kept), ""))
    return clean_dsn, ssl_opt


class PostgresStorage:
    """PostgreSQL backend implementing `Storage` with Neon-compatible pooling."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn
        self._pool: asyncpg.Pool | None = None

    def _pool_or_raise(self) -> asyncpg.Pool:
        if self._pool is None:
            raise RuntimeError("PostgresStorage.init() must be called before querying.")
        return self._pool

    async def init(self) -> None:
        """Create asyncpg pool, verify initial connection, and initialize schema."""
        if self._pool is not None:
            return
        clean_dsn, ssl_opt = sanitize_postgres_dsn(self._dsn)
        try:
            pool = await asyncpg.create_pool(
                dsn=clean_dsn, ssl=ssl_opt, min_size=0, max_size=5,
                max_inactive_connection_lifetime=240.0, statement_cache_size=0,
            )
            conn = await pool.acquire()
        except Exception:
            if "pool" in locals():
                await pool.close()
            raise RuntimeError("Failed to connect to PostgreSQL database.") from None
        try:
            await conn.execute(PG_SCHEMA_SQL)
        except Exception:
            await pool.release(conn)
            await pool.close()
            raise
        await pool.release(conn)
        self._pool = pool

    async def close(self) -> None:
        """Close the asyncpg connection pool."""
        if self._pool is not None:
            await self._pool.close()
            self._pool = None

    async def _exec(self, sql: str, *args: Any) -> int:
        async with self._pool_or_raise().acquire() as conn:
            return affected_rows(str(await conn.execute(sql, *args)))

    async def _fetch(self, sql: str, *args: Any) -> list[Any]:
        async with self._pool_or_raise().acquire() as conn:
            return list(await conn.fetch(sql, *args))

    async def add_message(self, user_id: int, role: str, content: str) -> None:
        """Append a chat message to user history."""
        sql = "INSERT INTO messages (user_id, role, content, created_at) VALUES ($1, $2, $3, $4)"
        await self._exec(sql, user_id, role, content, datetime.now(UTC))

    async def get_recent_messages(self, user_id: int, limit: int) -> list[ChatMessage]:
        """Return up to `limit` latest messages in chronological order."""
        if limit <= 0:
            return []
        q = ("SELECT id, user_id, role, content, created_at FROM messages "
             "WHERE user_id = $1 ORDER BY id DESC LIMIT $2")
        return [
            ChatMessage(int(r["id"]), int(r["user_id"]), str(r["role"]), str(r["content"]),
                        ensure_utc(r["created_at"]))
            for r in reversed(await self._fetch(q, user_id, limit))
        ]

    async def clear_messages(self, user_id: int) -> int:
        """Delete short-term dialog history for a user."""
        return await self._exec("DELETE FROM messages WHERE user_id = $1", user_id)

    async def add_memory(self, user_id: int, category: str, content: str) -> int:
        """Insert a long-term memory entry unless a case-insensitive duplicate exists."""
        if category not in VALID_MEMORY_CATEGORIES:
            raise ValueError(f"Unsupported memory category: {category!r}")
        cleaned = content.strip()
        if not cleaned:
            raise ValueError("Memory content cannot be empty.")
        folded = cleaned.casefold()
        async with self._pool_or_raise().acquire() as conn:
            async with conn.transaction():
                await conn.execute("SELECT pg_advisory_xact_lock($1)", user_id)
                rows = await conn.fetch(
                    "SELECT id, content FROM memories WHERE user_id = $1", user_id
                )
                for row in rows:
                    if str(row["content"]).casefold() == folded:
                        return int(row["id"])
                ins = ("INSERT INTO memories (user_id, category, content, created_at) "
                       "VALUES ($1, $2, $3, $4) RETURNING id")
                return int(await conn.fetchval(ins, user_id, category, cleaned, datetime.now(UTC)))

    async def list_memories(self, user_id: int) -> list[MemoryRecord]:
        """Return all persisted memories for a user ordered by id."""
        q = ("SELECT id, user_id, category, content, created_at "
             "FROM memories WHERE user_id = $1 ORDER BY id ASC")
        return [
            MemoryRecord(int(r["id"]), int(r["user_id"]), str(r["category"]), str(r["content"]),
                         ensure_utc(r["created_at"]))
            for r in await self._fetch(q, user_id)
        ]

    async def delete_memory(self, user_id: int, memory_id: int) -> bool:
        """Delete one memory record owned by `user_id`."""
        q = "DELETE FROM memories WHERE id = $1 AND user_id = $2"
        return await self._exec(q, memory_id, user_id) > 0

    async def clear_memories(self, user_id: int) -> int:
        """Remove all memory entries for `user_id`."""
        return await self._exec("DELETE FROM memories WHERE user_id = $1", user_id)

    async def get_setting(self, user_id: int, key: str) -> str | None:
        """Fetch a user setting value by key."""
        q = "SELECT value FROM settings WHERE user_id = $1 AND key = $2"
        rows = await self._fetch(q, user_id, key)
        return str(rows[0]["value"]) if rows else None

    async def set_setting(self, user_id: int, key: str, value: str) -> None:
        """Upsert a user setting value."""
        sql = ("INSERT INTO settings (user_id, key, value) VALUES ($1, $2, $3) "
               "ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value")
        await self._exec(sql, user_id, key, value)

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
               "VALUES ($1, $2, $3, $4, $5) RETURNING id")
        async with self._pool_or_raise().acquire() as conn:
            return int(await conn.fetchval(
                sql, user_id, cleaned, to_utc(run_at_utc), rrule_interval, datetime.now(UTC)
            ))

    async def list_reminders(self, user_id: int) -> list[ReminderRecord]:
        """List unsent reminders for `user_id` sorted chronologically."""
        q = (f"SELECT {_REM_COLS} FROM reminders "
             "WHERE user_id = $1 AND sent_at IS NULL ORDER BY run_at_utc ASC, id ASC")
        return [row_to_reminder(r) for r in await self._fetch(q, user_id)]

    async def delete_reminder(self, user_id: int, reminder_id: int) -> bool:
        """Delete a reminder owned by `user_id`."""
        q = "DELETE FROM reminders WHERE id = $1 AND user_id = $2"
        return await self._exec(q, reminder_id, user_id) > 0

    async def get_due_reminders(self, now_utc: datetime) -> list[ReminderRecord]:
        """Return unsent reminders due at or before `now_utc`."""
        q = (f"SELECT {_REM_COLS} FROM reminders "
             "WHERE sent_at IS NULL AND run_at_utc <= $1 ORDER BY run_at_utc ASC, id ASC")
        return [row_to_reminder(r) for r in await self._fetch(q, to_utc(now_utc))]

    async def mark_reminder_sent(self, reminder_id: int, next_run_at_utc: datetime | None) -> None:
        """Mark a one-time reminder sent or reschedule a recurring one."""
        if next_run_at_utc is None:
            q = "UPDATE reminders SET sent_at = $1 WHERE id = $2"
            await self._exec(q, datetime.now(UTC), reminder_id)
            return
        q = "UPDATE reminders SET run_at_utc = $1 WHERE id = $2"
        await self._exec(q, to_utc(next_run_at_utc), reminder_id)

    async def get_next_reminder_time(self) -> datetime | None:
        """Return the earliest scheduled `run_at_utc` among unsent reminders."""
        q = "SELECT MIN(run_at_utc) AS next_ts FROM reminders WHERE sent_at IS NULL"
        rows = await self._fetch(q)
        return ensure_utc(rows[0]["next_ts"]) if rows and rows[0]["next_ts"] is not None else None

    async def has_digest_for_date(self, user_id: int, local_date: str) -> bool:
        """Check whether daily digest was already sent for `local_date` (YYYY-MM-DD)."""
        q = "SELECT 1 FROM digest_log WHERE user_id = $1 AND local_date = $2"
        return bool(await self._fetch(q, user_id, local_date))

    async def mark_digest_sent(self, user_id: int, local_date: str) -> None:
        """Record idempotently that daily digest was delivered for `local_date`."""
        sql = ("INSERT INTO digest_log (user_id, local_date, sent_at) VALUES ($1, $2, $3) "
               "ON CONFLICT (user_id, local_date) DO NOTHING")
        await self._exec(sql, user_id, local_date, datetime.now(UTC))
