"""Unit tests for Neon PostgreSQL DSN sanitization, pool wiring, and storage factory."""

from __future__ import annotations

import ssl
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from bot.config import load_config
from bot.storage import PostgresStorage, SQLiteStorage, Storage, create_storage
from bot.storage.postgres import sanitize_postgres_dsn


class _FakeTx:
    async def __aenter__(self) -> _FakeTx:
        return self

    async def __aexit__(self, *args: object) -> None:
        return None


class _FakeConn:
    def __init__(self, *, fail_schema: bool = False) -> None:
        self.fail_schema = fail_schema
        self.calls: list[tuple[str, tuple[Any, ...]]] = []
        self.messages: list[dict[str, Any]] = []
        self.memories: list[dict[str, Any]] = []
        self.settings: dict[tuple[int, str], str] = {}
        self.reminders: list[dict[str, Any]] = []
        self.digests: set[tuple[int, str]] = set()
        self.next_id = 1

    def transaction(self) -> _FakeTx:
        return _FakeTx()

    async def execute(self, sql: str, *args: Any) -> str:
        self.calls.append((sql, args))
        if self.fail_schema and "CREATE TABLE" in sql:
            raise RuntimeError("schema DDL failed")
        if sql.startswith("INSERT INTO messages"):
            mid = self.next_id
            self.next_id += 1
            self.messages.append({
                "id": mid, "user_id": args[0], "role": args[1],
                "content": args[2], "created_at": args[3],
            })
            return "INSERT 0 1"
        if sql.startswith("DELETE FROM messages"):
            before = len(self.messages)
            self.messages = [m for m in self.messages if m["user_id"] != args[0]]
            return f"DELETE {before - len(self.messages)}"
        if sql.startswith("DELETE FROM memories WHERE id"):
            before = len(self.memories)
            self.memories = [
                m for m in self.memories if not (m["id"] == args[0] and m["user_id"] == args[1])
            ]
            return f"DELETE {before - len(self.memories)}"
        if sql.startswith("DELETE FROM memories WHERE user_id"):
            before = len(self.memories)
            self.memories = [m for m in self.memories if m["user_id"] != args[0]]
            return f"DELETE {before - len(self.memories)}"
        if sql.startswith("INSERT INTO settings"):
            self.settings[(args[0], args[1])] = args[2]
            return "INSERT 0 1"
        if sql.startswith("DELETE FROM reminders"):
            before = len(self.reminders)
            self.reminders = [
                r for r in self.reminders if not (r["id"] == args[0] and r["user_id"] == args[1])
            ]
            return f"DELETE {before - len(self.reminders)}"
        if sql.startswith("UPDATE reminders SET sent_at"):
            for r in self.reminders:
                if r["id"] == args[1]:
                    r["sent_at"] = args[0]
            return "UPDATE 1"
        if sql.startswith("UPDATE reminders SET run_at_utc"):
            for r in self.reminders:
                if r["id"] == args[1]:
                    r["run_at_utc"] = args[0]
            return "UPDATE 1"
        if sql.startswith("INSERT INTO digest_log"):
            self.digests.add((args[0], args[1]))
            return "INSERT 0 1"
        return "OK"

    async def fetch(self, sql: str, *args: Any) -> list[dict[str, Any]]:
        self.calls.append((sql, args))
        if "FROM messages" in sql:
            rows = [m for m in self.messages if m["user_id"] == args[0]]
            return list(reversed(rows))[: args[1]]
        if "FROM memories" in sql:
            return [m for m in self.memories if m["user_id"] == args[0]]
        if "FROM settings" in sql:
            val = self.settings.get((args[0], args[1]))
            return [{"value": val}] if val is not None else []
        if "SELECT MIN(run_at_utc)" in sql:
            times = [r["run_at_utc"] for r in self.reminders if r["sent_at"] is None]
            return [{"next_ts": min(times) if times else None}]
        if "FROM reminders WHERE user_id" in sql:
            return [r for r in self.reminders if r["user_id"] == args[0] and r["sent_at"] is None]
        if "FROM reminders WHERE sent_at IS NULL" in sql:
            return [
                r for r in self.reminders
                if r["sent_at"] is None and r["run_at_utc"] <= args[0]
            ]
        if "FROM digest_log" in sql:
            return [{"ok": 1}] if (args[0], args[1]) in self.digests else []
        return []

    async def fetchval(self, sql: str, *args: Any) -> int:
        self.calls.append((sql, args))
        mid = self.next_id
        self.next_id += 1
        if "INTO memories" in sql:
            self.memories.append({
                "id": mid, "user_id": args[0], "category": args[1],
                "content": args[2], "created_at": args[3],
            })
        elif "INTO reminders" in sql:
            self.reminders.append({
                "id": mid, "user_id": args[0], "text": args[1], "run_at_utc": args[2],
                "rrule_interval": args[3], "sent_at": None, "created_at": args[4],
            })
        return mid


class _FakePool:
    def __init__(self, conn: _FakeConn, *, fail_acquire: bool = False) -> None:
        self.conn = conn
        self.fail_acquire = fail_acquire
        self.released = 0
        self.closed = False

    async def _get_conn(self) -> _FakeConn:
        if self.fail_acquire:
            raise OSError("auth failed for secret_pass")
        return self.conn

    def acquire(self) -> Any:
        outer = self

        class _AcquireAwaitableOrCM:
            def __await__(self) -> Any:
                return outer._get_conn().__await__()

            async def __aenter__(self) -> _FakeConn:
                return await outer._get_conn()

            async def __aexit__(self, *args: object) -> None:
                await outer.release(outer.conn)

        return _AcquireAwaitableOrCM()

    async def release(self, conn: _FakeConn) -> None:
        self.released += 1

    async def close(self) -> None:
        self.closed = True


def test_sanitize_neon_dsn_strips_libpq_and_enables_ssl() -> None:
    raw = (
        "postgresql://user:s3cr3t@ep-test-123-pooler.eu-central-1.aws.neon.tech/neondb"
        "?sslmode=require&channel_binding=require&connect_timeout=5&application_name=bot"
    )
    clean_dsn, ssl_opt = sanitize_postgres_dsn(raw)
    assert "channel_binding" not in clean_dsn
    assert "connect_timeout" not in clean_dsn
    assert "sslmode" not in clean_dsn
    assert "application_name=bot" in clean_dsn
    assert isinstance(ssl_opt, ssl.SSLContext)


def test_sanitize_local_dsn_without_ssl_and_rejects_invalid() -> None:
    clean_dsn, ssl_opt = sanitize_postgres_dsn("postgres://u:p@localhost:5432/db?sslmode=disable")
    assert clean_dsn == "postgres://u:p@localhost:5432/db"
    assert ssl_opt is False

    with pytest.raises(ValueError) as exc_info:
        sanitize_postgres_dsn("mysql://user:secret_pass@localhost/db")
    assert "secret_pass" not in str(exc_info.value)


def test_create_storage_routes_by_database_url(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:test")
    monkeypatch.setenv("ALLOWED_USER_IDS", "1")
    monkeypatch.setenv("BOT_MODE", "polling")
    monkeypatch.delenv("DATABASE_URL", raising=False)
    assert isinstance(create_storage(load_config(load_env_file=False)), SQLiteStorage)

    monkeypatch.setenv("DATABASE_URL", "postgresql://u:p@ep.neon.tech/db?sslmode=require")
    assert isinstance(create_storage(load_config(load_env_file=False)), PostgresStorage)


async def test_postgres_storage_full_contract_with_fake_pool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}
    conn = _FakeConn()
    pool = _FakePool(conn)

    async def _fake_create_pool(**kwargs: Any) -> _FakePool:
        captured.update(kwargs)
        return pool

    monkeypatch.setattr("bot.storage.postgres.asyncpg.create_pool", _fake_create_pool)
    storage: Storage = PostgresStorage(
        "postgresql://user:pwd@ep.neon.tech/neondb?sslmode=require&channel_binding=require"
    )
    with pytest.raises(RuntimeError, match="init"):
        await storage.get_setting(1, "tz")

    await storage.init()
    try:
        assert captured["statement_cache_size"] == 0
        assert captured["min_size"] == 0
        assert captured["max_size"] == 5
        assert captured["max_inactive_connection_lifetime"] == 240.0
        assert isinstance(captured["ssl"], ssl.SSLContext)
        assert "channel_binding" not in captured["dsn"]

        await storage.add_message(1, "user", "hi")
        await storage.add_message(1, "assistant", "hello")
        assert [m.content for m in await storage.get_recent_messages(1, 5)] == ["hi", "hello"]
        assert await storage.get_recent_messages(1, 0) == []
        assert await storage.clear_messages(1) == 2

        m1 = await storage.add_memory(1, "rule", "Отвечай кратко")
        m2 = await storage.add_memory(1, "rule", "отвечай кратко")
        assert m1 == m2
        assert len(await storage.list_memories(1)) == 1
        assert await storage.delete_memory(1, m1) is True
        await storage.add_memory(1, "fact", "Проект")
        assert await storage.clear_memories(1) == 1

        await storage.set_setting(1, "tz", "UTC")
        assert await storage.get_setting(1, "tz") == "UTC"

        now = datetime(2026, 12, 15, 12, 0, tzinfo=UTC)
        with pytest.raises(ValueError, match="timezone-aware"):
            await storage.add_reminder(1, "naive", datetime(2026, 12, 15, 12, 0))
        r1 = await storage.add_reminder(1, "Встреча", now - timedelta(minutes=1))
        r2 = await storage.add_reminder(1, "Утро", now + timedelta(hours=1), "daily")
        assert [r.id for r in await storage.list_reminders(1)] == [r1, r2]
        assert [r.id for r in await storage.get_due_reminders(now)] == [r1]
        await storage.mark_reminder_sent(r1, None)
        assert await storage.get_next_reminder_time() == now + timedelta(hours=1)
        assert await storage.delete_reminder(1, r2) is True

        assert await storage.has_digest_for_date(1, "2026-12-15") is False
        await storage.mark_digest_sent(1, "2026-12-15")
        assert await storage.has_digest_for_date(1, "2026-12-15") is True
    finally:
        await storage.close()
    assert pool.closed is True


async def test_postgres_storage_init_closes_pool_on_acquire_and_schema_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pool_acq_fail = _FakePool(_FakeConn(), fail_acquire=True)

    async def _create_acq_fail(**kwargs: Any) -> _FakePool:
        return pool_acq_fail

    monkeypatch.setattr("bot.storage.postgres.asyncpg.create_pool", _create_acq_fail)
    storage = PostgresStorage("postgresql://user:SuperSecretPwd@localhost:5432/db")
    with pytest.raises(RuntimeError) as exc_info:
        await storage.init()
    assert "SuperSecretPwd" not in str(exc_info.value)
    assert pool_acq_fail.closed is True

    pool_ddl_fail = _FakePool(_FakeConn(fail_schema=True))

    async def _create_ddl_fail(**kwargs: Any) -> _FakePool:
        return pool_ddl_fail

    monkeypatch.setattr("bot.storage.postgres.asyncpg.create_pool", _create_ddl_fail)
    storage2 = PostgresStorage("postgresql://user:pwd@localhost:5432/db")
    with pytest.raises(RuntimeError, match="schema DDL failed"):
        await storage2.init()
    assert pool_ddl_fail.released == 1
    assert pool_ddl_fail.closed is True
