"""Stage 5 tests: aiohttp `/health`, `202 /tick`, `/webhook` secret, and shutdown ordering."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from aiogram import Bot, Dispatcher
from aiogram.client.session.base import BaseSession
from aiogram.methods import TelegramMethod
from aiogram.methods.base import TelegramType
from aiogram.types import Message
from aiohttp.test_utils import TestClient, TestServer

import bot.main as main_mod
from bot.config import Config
from bot.storage.sqlite import SQLiteStorage
from bot.web import create_web_app


class _DummySession(BaseSession):
    async def close(self) -> None:
        return None

    async def make_request(
        self,
        bot: Bot,
        method: TelegramMethod[TelegramType],
        timeout: int | None = None,  # noqa: ASYNC109
    ) -> Any:
        return True

    async def stream_content(
        self,
        url: str,
        headers: dict[str, Any] | None = None,
        timeout: int = 30,  # noqa: ASYNC109
        chunk_size: int = 65536,
        raise_for_status: bool = True,
    ) -> Any:
        yield b""


class _FakeScheduler:
    def __init__(self, *, hold_event: asyncio.Event | None = None) -> None:
        self.hold_event = hold_event
        self.calls: int = 0
        self.ran_event = asyncio.Event()

    async def run_due_jobs(self, notifier: Any, now_utc: datetime | None = None) -> int:
        self.calls += 1
        if self.hold_event is not None:
            await self.hold_event.wait()
        self.ran_event.set()
        return 0


def _webhook_config() -> Config:
    return Config(
        telegram_bot_token="123456:TESTTOKEN",
        allowed_user_ids=frozenset({100}),
        bot_mode="webhook",
        webhook_base_url="https://example.onrender.com",
        webhook_path="/webhook",
        webhook_secret="tg_secret_123",
        tick_secret="tick_secret_xyz",
    )


async def _noop_notifier(user_id: int, text: str) -> None:
    return None


@pytest.mark.asyncio
async def test_health_tick_auth_and_inflight_dedup() -> None:
    cfg = _webhook_config()
    dp = Dispatcher()
    bot = Bot(token=cfg.telegram_bot_token, session=_DummySession())
    gate = asyncio.Event()
    scheduler = _FakeScheduler(hold_event=gate)
    bg_tasks: set[asyncio.Task[None]] = set()
    app = create_web_app(cfg, dp, bot, scheduler, _noop_notifier, bg_tasks)  # type: ignore[arg-type]

    async with TestClient(TestServer(app)) as client:
        health = await client.get("/health")
        assert health.status == 200
        assert await health.json() == {"status": "ok"}
        assert scheduler.calls == 0

        # Unauthorized tick cases (missing, wrong header, secret in query only)
        assert (await client.post("/tick")).status == 401
        assert (await client.post("/tick", headers={"X-Tick-Secret": "wrong"})).status == 401
        assert (await client.get(f"/tick?secret={cfg.tick_secret}")).status == 401
        assert scheduler.calls == 0

        # Valid X-Tick-Secret returns 202 immediately while run_due_jobs is in flight
        resp1 = await client.post("/tick", headers={"X-Tick-Secret": cfg.tick_secret})
        assert resp1.status == 202
        assert await resp1.json() == {"status": "accepted"}
        await asyncio.sleep(0)
        assert scheduler.calls == 1

        # Second concurrent tick does not start a duplicate job
        resp2 = await client.get(
            "/tick", headers={"Authorization": f"Bearer {cfg.tick_secret}"}
        )
        assert resp2.status == 202
        assert await resp2.json() == {"status": "already_running"}
        assert scheduler.calls == 1

        # Release first tick; next authorized tick can run again
        gate.set()
        await asyncio.wait_for(scheduler.ran_event.wait(), timeout=2.0)
        await asyncio.sleep(0)
        resp3 = await client.post(
            "/tick", headers={"Authorization": f"Bearer {cfg.tick_secret}"}
        )
        assert resp3.status == 202
        assert await resp3.json() == {"status": "accepted"}
        await asyncio.sleep(0)
        assert scheduler.calls == 2
        assert not bg_tasks


@pytest.mark.asyncio
async def test_webhook_secret_validation_and_dispatch() -> None:
    cfg = _webhook_config()
    dp = Dispatcher()
    seen_texts: list[str] = []
    handled = asyncio.Event()

    @dp.message()
    async def _catch(message: Message) -> None:
        if message.text:
            seen_texts.append(message.text)
        handled.set()

    bot = Bot(token=cfg.telegram_bot_token, session=_DummySession())
    scheduler = _FakeScheduler()
    bg_tasks: set[asyncio.Task[None]] = set()
    app = create_web_app(cfg, dp, bot, scheduler, _noop_notifier, bg_tasks)  # type: ignore[arg-type]

    payload = {
        "update_id": 1001,
        "message": {
            "message_id": 7,
            "date": int(datetime.now(UTC).timestamp()),
            "chat": {"id": 100, "type": "private"},
            "from": {"id": 100, "is_bot": False, "first_name": "Test"},
            "text": "ping webhook",
        },
    }

    async with TestClient(TestServer(app)) as client:
        assert (await client.post("/webhook", json=payload)).status == 401
        wrong = await client.post(
            "/webhook",
            json=payload,
            headers={"X-Telegram-Bot-Api-Secret-Token": "wrong"},
        )
        assert wrong.status == 401

        ok = await client.post(
            "/webhook",
            json=payload,
            headers={"X-Telegram-Bot-Api-Secret-Token": cfg.webhook_secret},
        )
        assert ok.status == 200
        await asyncio.wait_for(handled.wait(), timeout=2.0)
        assert seen_texts == ["ping webhook"]


@pytest.mark.asyncio
async def test_main_shutdown_drains_tasks_before_closing_router_and_storage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    events: list[str] = []
    storage = SQLiteStorage(str(tmp_path / "main.db"))
    orig_close = storage.close

    async def _tracked_storage_close() -> None:
        events.append("storage.close")
        await orig_close()

    monkeypatch.setattr(storage, "close", _tracked_storage_close)

    class _FakeRouter:
        async def aclose(self) -> None:
            events.append("router.aclose")

        async def chat(self, *args: Any, **kwargs: Any) -> Any:
            raise AssertionError("not used")

        async def transcribe(self, *args: Any, **kwargs: Any) -> str:
            return ""

    monkeypatch.setattr(main_mod, "create_storage", lambda cfg: storage)
    monkeypatch.setattr(main_mod, "OpenAICompatRouter", lambda cfg: _FakeRouter())
    monkeypatch.setattr(main_mod, "Bot", lambda token: Bot(token=token, session=_DummySession()))

    cfg = Config(
        telegram_bot_token="123456:TESTTOKEN",
        allowed_user_ids=frozenset({100}),
        sqlite_path=str(tmp_path / "main.db"),
    )
    runtime = main_mod.build_runtime(cfg)

    async def _tracked_assistant_drain(max_wait_sec: float = 5.0) -> None:
        events.append("assistant.drain")

    monkeypatch.setattr(runtime.assistant, "drain_background_tasks", _tracked_assistant_drain)

    async def _bg_job() -> None:
        await asyncio.sleep(0.01)
        events.append("bg_task.done")

    await storage.init()
    task = asyncio.create_task(_bg_job())
    runtime.bg_tasks.add(task)
    task.add_done_callback(runtime.bg_tasks.discard)

    await runtime.dp.emit_shutdown()

    assert events == ["assistant.drain", "bg_task.done", "router.aclose", "storage.close"]


@pytest.mark.asyncio
async def test_webhook_app_shutdown_drains_inflight_tick_before_closing_bot_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    events: list[str] = []
    storage = SQLiteStorage(str(tmp_path / "web_shutdown.db"))

    class _TrackedSession(_DummySession):
        async def close(self) -> None:
            events.append("bot.session.close")

    class _FakeRouter:
        async def aclose(self) -> None:
            events.append("router.aclose")

        async def chat(self, *args: Any, **kwargs: Any) -> Any:
            raise AssertionError("not used")

        async def transcribe(self, *args: Any, **kwargs: Any) -> str:
            return ""

    session = _TrackedSession()
    monkeypatch.setattr(main_mod, "create_storage", lambda cfg: storage)
    monkeypatch.setattr(main_mod, "OpenAICompatRouter", lambda cfg: _FakeRouter())
    monkeypatch.setattr(main_mod, "Bot", lambda token: Bot(token=token, session=session))

    cfg = _webhook_config()
    runtime = main_mod.build_runtime(cfg)

    async def _set_webhook(*args: Any, **kwargs: Any) -> bool:
        return True

    monkeypatch.setattr(runtime.bot, "set_webhook", _set_webhook)

    tick_started = asyncio.Event()

    async def _slow_due_jobs(notifier: Any, now_utc: Any = None) -> int:
        tick_started.set()
        await asyncio.sleep(0.03)
        events.append("tick.finished")
        return 0

    monkeypatch.setattr(runtime.scheduler, "run_due_jobs", _slow_due_jobs)
    app = create_web_app(
        cfg,
        runtime.dp,
        runtime.bot,
        runtime.scheduler,
        runtime.notifier,
        runtime.bg_tasks,
    )

    server = TestServer(app)
    client = TestClient(server)
    await client.start_server()
    resp = await client.post("/tick", headers={"X-Tick-Secret": cfg.tick_secret})
    assert resp.status == 202
    await asyncio.wait_for(tick_started.wait(), timeout=2.0)
    await client.close()

    assert "tick.finished" in events
    assert "bot.session.close" in events
    assert events.index("tick.finished") < events.index("bot.session.close")
