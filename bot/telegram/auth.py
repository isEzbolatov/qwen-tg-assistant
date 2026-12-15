"""Telegram sender authorization guard."""

from __future__ import annotations

from aiogram.types import Message

from bot.config import Config


async def authorize_message(message: Message, config: Config) -> int | None:
    """Return authorized `user_id` or reply and return `None` when blocked."""
    if message.from_user is None:
        return None
    user_id = message.from_user.id
    if not config.allowed_user_ids:
        if config.dev_allow_setup and config.bot_mode == "polling":
            await message.answer(
                "Бот в режиме первичной настройки (ALLOWED_USER_IDS пуст).\n"
                f"Твой Telegram user_id: `{user_id}`\n"
                "Добавь его в `ALLOWED_USER_IDS` в `.env` и перезапусти бота.",
                parse_mode="Markdown",
            )
            return None
        await message.answer("Доступ запрещён.")
        return None
    if user_id not in config.allowed_user_ids:
        await message.answer("Доступ запрещён.")
        return None
    return user_id
