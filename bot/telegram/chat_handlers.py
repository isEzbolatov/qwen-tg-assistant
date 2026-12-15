"""Telegram handlers for free-form text, voice, and photo messages."""

from __future__ import annotations

import asyncio
import contextlib
import io
import mimetypes
from collections.abc import AsyncIterator

from aiogram import Bot, F, Router
from aiogram.enums import ChatAction
from aiogram.exceptions import TelegramAPIError
from aiogram.types import Message

from bot.config import Config
from bot.services import AssistantError, AssistantService
from bot.telegram.auth import authorize_message
from bot.telegram.formatting import send_safe

MAX_VOICE_BYTES = 20 * 1024 * 1024
MAX_PHOTO_BYTES = 10 * 1024 * 1024
_TYPING_INTERVAL_SEC = 4.0


@contextlib.asynccontextmanager
async def _typing_indicator(message: Message) -> AsyncIterator[None]:
    stop_event = asyncio.Event()

    async def _loop() -> None:
        while not stop_event.is_set():
            if message.bot is not None:
                try:
                    await message.bot.send_chat_action(
                        chat_id=message.chat.id, action=ChatAction.TYPING
                    )
                except (TelegramAPIError, OSError):
                    pass
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=_TYPING_INTERVAL_SEC)
            except TimeoutError:
                continue

    task = asyncio.create_task(_loop())
    try:
        yield
    finally:
        stop_event.set()
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


def _detect_image_mime(image_bytes: bytes, file_path: str | None) -> str:
    if image_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if image_bytes.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if image_bytes.startswith(b"RIFF") and image_bytes[8:12] == b"WEBP":
        return "image/webp"
    if image_bytes.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if file_path:
        guessed, _ = mimetypes.guess_type(file_path)
        if guessed and guessed.startswith("image/"):
            return guessed
    return "image/jpeg"


async def _download_limited(
    bot: Bot, file_id: str, declared_size: int | None, max_bytes: int
) -> tuple[bytes, str | None] | None:
    if declared_size is not None and declared_size > max_bytes:
        return None
    try:
        tg_file = await bot.get_file(file_id)
        if tg_file.file_size is not None and tg_file.file_size > max_bytes:
            return None
        if not tg_file.file_path:
            raise AssistantError("Telegram не вернул путь к файлу.")
        buf = io.BytesIO()
        await bot.download_file(tg_file.file_path, destination=buf)
    except TelegramAPIError:
        raise AssistantError("Не удалось загрузить файл из Telegram. Попробуй ещё раз.") from None
    data = buf.getvalue()
    if len(data) > max_bytes:
        return None
    return data, tg_file.file_path


def create_chat_router(config: Config, assistant: AssistantService) -> Router:
    """Build router handling voice, photo, and text dialog messages."""
    router = Router(name="chat")

    @router.message(F.voice)
    async def handle_voice(message: Message) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None or message.voice is None or message.bot is None:
            return
        try:
            downloaded = await _download_limited(
                message.bot, message.voice.file_id, message.voice.file_size, MAX_VOICE_BYTES
            )
            if downloaded is None:
                await send_safe(message, "Голосовое слишком большое (лимит 20 МБ).")
                return
            data, _ = downloaded
            async with _typing_indicator(message):
                reply = await assistant.reply_voice(
                    user_id, data, mime_type=message.voice.mime_type or "audio/ogg"
                )
        except AssistantError as exc:
            await send_safe(message, str(exc))
            return
        await send_safe(message, reply)

    @router.message(F.photo)
    async def handle_photo(message: Message) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None or not message.photo or message.bot is None:
            return
        largest = message.photo[-1]
        try:
            downloaded = await _download_limited(
                message.bot, largest.file_id, largest.file_size, MAX_PHOTO_BYTES
            )
            if downloaded is None:
                await send_safe(message, "Изображение слишком большое (лимит 10 МБ).")
                return
            data, file_path = downloaded
            mime_type = _detect_image_mime(data, file_path)
            async with _typing_indicator(message):
                reply = await assistant.reply_photo(
                    user_id, data, mime_type=mime_type, caption=message.caption or ""
                )
        except AssistantError as exc:
            await send_safe(message, str(exc))
            return
        await send_safe(message, reply)

    @router.message(F.text)
    async def handle_text(message: Message) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None or message.text is None:
            return
        text = message.text.strip()
        if not text:
            return
        if text.startswith("/"):
            await send_safe(message, "Неизвестная команда. Список команд: /help.")
            return
        try:
            async with _typing_indicator(message):
                reply = await assistant.reply_text(user_id, text)
        except AssistantError as exc:
            await send_safe(message, str(exc))
            return
        await send_safe(message, reply)

    return router
