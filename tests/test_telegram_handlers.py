"""Stage 3 tests: AssistantService, Telegram auth, formatting, commands, and media handlers."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from aiogram import Bot, Dispatcher
from aiogram.client.session.base import BaseSession
from aiogram.exceptions import TelegramBadRequest
from aiogram.methods import GetFile, SendChatAction, SendMessage, TelegramMethod
from aiogram.methods.base import TelegramType
from aiogram.types import Chat, File, Message, PhotoSize, Update, User, Voice

from bot.config import Config
from bot.llm.types import LLMConfigurationError, LLMResponse
from bot.services import AssistantService, MemoryService
from bot.storage.sqlite import SQLiteStorage
from bot.telegram import (
    MAX_PHOTO_BYTES,
    MAX_VOICE_BYTES,
    authorize_message,
    create_chat_router,
    create_commands_router,
    send_safe,
    split_message,
)


class _FakeTelegramSession(BaseSession):
    def __init__(self, *, reject_markdown: bool = False) -> None:
        super().__init__()
        self.reject_markdown = reject_markdown
        self.sent_messages: list[SendMessage] = []
        self.chat_actions: list[str] = []
        self.get_file_calls: list[str] = []
        self.files: dict[str, tuple[str, bytes, int | None]] = {}

    async def close(self) -> None:
        return None

    async def make_request(
        self,
        bot: Bot,
        method: TelegramMethod[TelegramType],
        timeout: int | None = None,  # noqa: ASYNC109
    ) -> Any:
        if isinstance(method, SendMessage):
            if self.reject_markdown and method.parse_mode == "Markdown":
                raise TelegramBadRequest(method=method, message="Bad Request: can't parse entities")
            self.sent_messages.append(method)
            chat_id = int(method.chat_id) if isinstance(method.chat_id, (int, str)) else 0
            return Message(
                message_id=len(self.sent_messages) + 100,
                date=datetime.now(UTC),
                chat=Chat(id=chat_id, type="private"),
                text=method.text,
            )
        if isinstance(method, SendChatAction):
            self.chat_actions.append(str(method.action))
            return True
        if isinstance(method, GetFile):
            self.get_file_calls.append(method.file_id)
            file_path, data, reported_size = self.files[method.file_id]
            return File(
                file_id=method.file_id,
                file_unique_id=f"u_{method.file_id}",
                file_size=reported_size if reported_size is not None else len(data),
                file_path=file_path,
            )
        return True

    async def stream_content(
        self,
        url: str,
        headers: dict[str, Any] | None = None,
        timeout: int = 30,  # noqa: ASYNC109
        chunk_size: int = 65536,
        raise_for_status: bool = True,
    ) -> AsyncGenerator[bytes, None]:
        for file_path, data, _ in self.files.values():
            if url.endswith(file_path):
                yield data
                return
        raise AssertionError(f"Unexpected stream url: {url}")


class _FakeRouter:
    def __init__(self, *, groq_configured: bool = True) -> None:
        self.groq_configured = groq_configured
        self.chat_calls: list[dict[str, Any]] = []
        self.transcribe_calls: list[tuple[bytes, str, str]] = []
        self.next_reply = "Готово!"
        self.next_transcript = "привет из голосового"

    async def chat(
        self,
        messages: list[dict[str, Any]],
        model_override: str | None = None,
        tools: list[dict[str, Any]] | None = None,
        image_data_url: str | None = None,
        disable_thinking: bool = False,
        allow_openrouter_fallback: bool = True,
    ) -> LLMResponse:
        self.chat_calls.append(
            {
                "messages": messages,
                "model_override": model_override,
                "image_data_url": image_data_url,
                "disable_thinking": disable_thinking,
            }
        )
        if disable_thinking:
            return LLMResponse(
                text='{"add":[],"delete_ids":[]}', tool_calls=[], provider="fake", model="m"
            )
        return LLMResponse(text=self.next_reply, tool_calls=[], provider="fake", model="m")

    async def transcribe(self, audio_bytes: bytes, filename: str, mime_type: str) -> str:
        self.transcribe_calls.append((audio_bytes, filename, mime_type))
        if not self.groq_configured:
            raise LLMConfigurationError("GROQ_API_KEY is missing")
        return self.next_transcript

    async def aclose(self) -> None:
        return None


def _make_config(
    *,
    allowed_user_ids: frozenset[int] = frozenset({100}),
    dev_allow_setup: bool = False,
    auto_learn: bool = True,
) -> Config:
    return Config(
        telegram_bot_token="123456:TESTTOKEN",
        allowed_user_ids=allowed_user_ids,
        dev_allow_setup=dev_allow_setup,
        bot_mode="polling",
        auto_learn=auto_learn,
    )


def _make_message(
    bot: Bot,
    *,
    user_id: int | None = 100,
    text: str | None = None,
    voice: Voice | None = None,
    photo: list[PhotoSize] | None = None,
    caption: str | None = None,
    update_id: int = 1,
) -> tuple[Update, Message]:
    from_user = User(id=user_id, is_bot=False, first_name="Test") if user_id is not None else None
    msg = Message(
        message_id=update_id,
        date=datetime.now(UTC),
        chat=Chat(id=user_id or 100, type="private"),
        from_user=from_user,
        text=text,
        voice=voice,
        photo=photo,
        caption=caption,
    ).as_(bot)
    return Update(update_id=update_id, message=msg), msg


async def _build_app(
    tmp_path: Path,
    *,
    config: Config | None = None,
    groq_configured: bool = True,
    reject_markdown: bool = False,
) -> tuple[
    SQLiteStorage,
    _FakeRouter,
    MemoryService,
    AssistantService,
    _FakeTelegramSession,
    Bot,
    Dispatcher,
]:
    cfg = config or _make_config()
    storage = SQLiteStorage(str(tmp_path / "bot.db"))
    await storage.init()
    router = _FakeRouter(groq_configured=groq_configured)
    memory = MemoryService(storage, router, cfg)
    assistant = AssistantService(storage, router, memory, cfg)
    session = _FakeTelegramSession(reject_markdown=reject_markdown)
    bot = Bot(token=cfg.telegram_bot_token, session=session)
    dp = Dispatcher()
    dp.include_router(create_commands_router(cfg, assistant, memory))
    dp.include_router(create_chat_router(cfg, assistant))
    return storage, router, memory, assistant, session, bot, dp


@pytest.mark.asyncio
async def test_authorize_message_variants() -> None:
    session = _FakeTelegramSession()
    bot = Bot(token="123456:TESTTOKEN", session=session)
    try:
        _, no_user = _make_message(bot, user_id=None, text="hi")
        assert await authorize_message(no_user, _make_config()) is None

        _, intruder = _make_message(bot, user_id=999, text="hi")
        assert await authorize_message(intruder, _make_config()) is None
        assert session.sent_messages[-1].text == "Доступ запрещён."

        _, owner = _make_message(bot, user_id=100, text="hi")
        assert await authorize_message(owner, _make_config()) == 100

        _, setup_msg = _make_message(bot, user_id=777, text="/start")
        closed_cfg = _make_config(allowed_user_ids=frozenset(), dev_allow_setup=False)
        assert await authorize_message(setup_msg, closed_cfg) is None
        assert session.sent_messages[-1].text == "Доступ запрещён."

        setup_cfg = _make_config(allowed_user_ids=frozenset(), dev_allow_setup=True)
        assert await authorize_message(setup_msg, setup_cfg) is None
        assert "777" in session.sent_messages[-1].text
    finally:
        await bot.session.close()


@pytest.mark.asyncio
async def test_split_message_and_send_safe_markdown_fallback() -> None:
    text = ("Абзац текста.\n\n" * 5) + ("x" * 95)
    parts = split_message(text, max_len=60)
    assert len(parts) > 1
    assert all(len(part) <= 60 for part in parts)
    assert "".join(parts).replace("\n", "") == text.replace("\n", "")

    session = _FakeTelegramSession(reject_markdown=True)
    bot = Bot(token="123456:TESTTOKEN", session=session)
    try:
        _, msg = _make_message(bot, text="hi")
        await send_safe(msg, "Незакрытый *markdown")
        assert len(session.sent_messages) == 1
        assert session.sent_messages[0].parse_mode is None
    finally:
        await bot.session.close()


@pytest.mark.asyncio
async def test_commands_flow_and_unauthorized_blocking(tmp_path: Path) -> None:
    storage, _, memory, assistant, session, bot, dp = await _build_app(tmp_path)
    try:
        intruder_upd, _ = _make_message(bot, user_id=999, text="/remember secret", update_id=1)
        await dp.feed_update(bot, intruder_upd)
        assert session.sent_messages[-1].text == "Доступ запрещён."
        assert await memory.list_memories(999) == []

        for idx, cmd in enumerate(
            [
                "/start",
                "/help",
                "/remember Живу в Москве",
                "/remember rule: Пиши кратко",
                "/memory",
                "/model qwen3.8",
                "/model",
                "/model default",
            ],
            start=2,
        ):
            upd, _ = _make_message(bot, user_id=100, text=cmd, update_id=idx)
            await dp.feed_update(bot, upd)

        texts = [m.text for m in session.sent_messages]
        assert any("привет" in t.lower() for t in texts)
        assert any("/remember" in t for t in texts)
        assert any("Запомнил (правило" in t for t in texts)
        assert any("Живу в Москве" in t and "Пиши кратко" in t for t in texts)
        assert await assistant.get_active_model(100) == "qwen4"

        memories = await memory.list_memories(100)
        assert len(memories) == 2
        upd_forget_one, _ = _make_message(
            bot, user_id=100, text=f"/forget {memories[0].id}", update_id=20
        )
        await dp.feed_update(bot, upd_forget_one)
        assert len(await memory.list_memories(100)) == 1

        upd_forget_all, _ = _make_message(bot, user_id=100, text="/forget all", update_id=21)
        await dp.feed_update(bot, upd_forget_all)
        assert await memory.list_memories(100) == []

        await storage.add_message(100, "user", "old")
        upd_reset, _ = _make_message(bot, user_id=100, text="/reset", update_id=22)
        await dp.feed_update(bot, upd_reset)
        assert await storage.get_recent_messages(100, 10) == []
    finally:
        await assistant.drain_background_tasks()
        await bot.session.close()
        await storage.close()


@pytest.mark.asyncio
async def test_text_chat_and_background_learning(tmp_path: Path) -> None:
    storage, router, _, assistant, session, bot, dp = await _build_app(tmp_path)
    try:
        upd, _ = _make_message(
            bot, user_id=100, text="Меня зовут Алексей, запомни пожалуйста", update_id=1
        )
        await dp.feed_update(bot, upd)
        await assistant.drain_background_tasks()

        assert session.sent_messages[-1].text == "Готово!"
        assert "typing" in session.chat_actions
        assert any(call["disable_thinking"] for call in router.chat_calls)
        history = await storage.get_recent_messages(100, 10)
        assert [m.role for m in history] == ["user", "assistant"]
    finally:
        await bot.session.close()
        await storage.close()


@pytest.mark.asyncio
async def test_voice_handler_transcription_missing_key_and_size_limit(tmp_path: Path) -> None:
    storage, router, _, assistant, session, bot, dp = await _build_app(
        tmp_path, config=_make_config(auto_learn=False)
    )
    try:
        session.files["v_ok"] = ("voice/file_1.ogg", b"OggS\x00\x02audio", None)
        upd_ok, _ = _make_message(
            bot,
            user_id=100,
            voice=Voice(file_id="v_ok", file_unique_id="uv_ok", duration=3, mime_type="audio/ogg"),
            update_id=1,
        )
        await dp.feed_update(bot, upd_ok)
        assert router.transcribe_calls[0][1] == "voice.ogg"
        assert router.chat_calls[-1]["messages"][-1]["content"] == (
            "[Голосовое сообщение] привет из голосового"
        )

        router.next_transcript = "   "
        upd_empty_tx, _ = _make_message(
            bot,
            user_id=100,
            voice=Voice(file_id="v_ok", file_unique_id="uv_ok", duration=2),
            update_id=4,
        )
        await dp.feed_update(bot, upd_empty_tx)
        assert "разобрать речь" in session.sent_messages[-1].text

        router.groq_configured = False
        upd_no_key, _ = _make_message(
            bot,
            user_id=100,
            voice=Voice(file_id="v_ok", file_unique_id="uv_ok", duration=2),
            update_id=2,
        )
        await dp.feed_update(bot, upd_no_key)
        assert "GROQ_API_KEY" in session.sent_messages[-1].text

        # Pre-check by declared file_size avoids calling get_file at all
        get_file_before = len(session.get_file_calls)
        upd_too_big, _ = _make_message(
            bot,
            user_id=100,
            voice=Voice(
                file_id="v_big",
                file_unique_id="uv_big",
                duration=99,
                file_size=MAX_VOICE_BYTES + 1,
            ),
            update_id=3,
        )
        await dp.feed_update(bot, upd_too_big)
        assert len(session.get_file_calls) == get_file_before
        assert "20 МБ" in session.sent_messages[-1].text
    finally:
        await assistant.drain_background_tasks()
        await bot.session.close()
        await storage.close()


@pytest.mark.asyncio
async def test_photo_handler_preserves_real_mime_and_enforces_limit(tmp_path: Path) -> None:
    storage, router, _, assistant, session, bot, dp = await _build_app(
        tmp_path, config=_make_config(auto_learn=False)
    )
    try:
        png_bytes = b"\x89PNG\r\n\x1a\nfake-png-payload"
        session.files["p_png"] = ("photos/image.png", png_bytes, None)
        upd_png, _ = _make_message(
            bot,
            user_id=100,
            photo=[PhotoSize(file_id="p_png", file_unique_id="up_png", width=100, height=100)],
            caption="Что на скриншоте?",
            update_id=1,
        )
        await dp.feed_update(bot, upd_png)
        data_url = router.chat_calls[-1]["image_data_url"]
        assert isinstance(data_url, str)
        assert data_url.startswith("data:image/png;base64,")
        assert router.chat_calls[-1]["messages"][-1]["content"] == "Что на скриншоте?"

        # Post-download size limit check (Telegram omitted file_size initially, body > 10MB)
        session.files["p_over"] = ("photos/huge.jpg", b"x" * (MAX_PHOTO_BYTES + 1), 1024)
        chat_calls_before = len(router.chat_calls)
        upd_over, _ = _make_message(
            bot,
            user_id=100,
            photo=[
                PhotoSize(
                    file_id="p_over",
                    file_unique_id="up_over",
                    width=4000,
                    height=4000,
                    file_size=None,
                )
            ],
            update_id=2,
        )
        await dp.feed_update(bot, upd_over)
        assert len(router.chat_calls) == chat_calls_before
        assert "10 МБ" in session.sent_messages[-1].text
    finally:
        await asyncio.sleep(0)
        await assistant.drain_background_tasks()
        await bot.session.close()
        await storage.close()
