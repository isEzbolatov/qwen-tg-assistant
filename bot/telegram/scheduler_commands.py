"""Telegram command handlers for web search, reminders, timezone, and morning digest."""

from __future__ import annotations

from zoneinfo import ZoneInfo

from aiogram import Router
from aiogram.enums import ChatAction
from aiogram.exceptions import TelegramAPIError
from aiogram.filters import Command, CommandObject
from aiogram.types import Message

from bot.config import Config
from bot.services import AssistantError, AssistantService, SchedulerService
from bot.telegram.auth import authorize_message
from bot.telegram.formatting import send_safe


def create_scheduler_commands_router(
    config: Config,
    assistant: AssistantService,
    scheduler: SchedulerService,
) -> Router:
    """Build router for `/search`, `/remind`, `/reminders`, `/delremind`, `/tz`, and `/digest`."""
    router = Router(name="scheduler_commands")

    @router.message(Command("search"))
    async def cmd_search(message: Message, command: CommandObject) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        query = (command.args or "").strip()
        if not query:
            await send_safe(message, "Использование: `/search <поисковый запрос>`.")
            return
        if message.bot is not None:
            try:
                await message.bot.send_chat_action(
                    chat_id=message.chat.id, action=ChatAction.TYPING
                )
            except (TelegramAPIError, OSError):
                pass
        try:
            reply = await assistant.search_and_summarize(user_id, query)
        except AssistantError as exc:
            await send_safe(message, str(exc))
            return
        await send_safe(message, reply)

    @router.message(Command("remind"))
    async def cmd_remind(message: Message, command: CommandObject) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        raw = (command.args or "").strip()
        try:
            rem = await scheduler.schedule_reminder_from_command(user_id, raw)
        except ValueError as exc:
            await send_safe(message, str(exc))
            return
        tz_name = await scheduler.get_timezone(user_id)
        local_dt = rem.run_at_utc.astimezone(ZoneInfo(tz_name)).strftime("%d.%m %H:%M")
        suffix = " (ежедневно)" if rem.rrule_interval == "daily" else ""
        await send_safe(
            message, f"Напоминание `#{rem.id}` на `{local_dt}` ({tz_name}){suffix}: {rem.text}"
        )

    @router.message(Command("reminders"))
    async def cmd_reminders(message: Message) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        items = await scheduler.list_reminders(user_id)
        if not items:
            await send_safe(
                message, "Активных напоминаний нет. Добавь через `/remind 15m | Проверить почту`."
            )
            return
        tz_name = await scheduler.get_timezone(user_id)
        tz = ZoneInfo(tz_name)
        lines = [f"*Напоминания ({tz_name}):*"]
        for rem in items:
            local_dt = rem.run_at_utc.astimezone(tz).strftime("%d.%m %H:%M")
            badge = " [ежедневно]" if rem.rrule_interval == "daily" else ""
            lines.append(f"`#{rem.id}` {local_dt}{badge} — {rem.text}")
        await send_safe(message, "\n".join(lines))

    @router.message(Command("delremind"))
    async def cmd_delremind(message: Message, command: CommandObject) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        arg = (command.args or "").strip().lstrip("#")
        try:
            rem_id = int(arg)
        except ValueError:
            await send_safe(message, "Использование: `/delremind <id>` (например `/delremind 2`).")
            return
        if await scheduler.delete_reminder(user_id, rem_id):
            await send_safe(message, f"Напоминание `#{rem_id}` удалено.")
        else:
            await send_safe(message, f"Напоминание `#{rem_id}` не найдено.")

    @router.message(Command("tz"))
    async def cmd_tz(message: Message, command: CommandObject) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        arg = (command.args or "").strip()
        if not arg:
            current = await scheduler.get_timezone(user_id)
            await send_safe(
                message,
                f"Текущий часовой пояс: `{current}`\n"
                "Сменить: `/tz Europe/Moscow` или `/tz UTC+3`.",
            )
            return
        try:
            updated = await scheduler.set_timezone(user_id, arg)
        except ValueError as exc:
            await send_safe(message, str(exc))
            return
        await send_safe(message, f"Часовой пояс обновлён: `{updated}`.")

    @router.message(Command("digest"))
    async def cmd_digest(message: Message, command: CommandObject) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        arg = (command.args or "").strip()
        if not arg:
            settings = await scheduler.get_digest_settings(user_id)
            state = "включён" if settings.enabled else "выключен"
            await send_safe(
                message,
                f"Утренний дайджест: *{state}* в `{settings.time_hhmm}`.\n"
                "Изменить: `/digest 09:00`, `/digest on` или `/digest off`.",
            )
            return
        try:
            updated = await scheduler.set_digest_settings(user_id, arg)
        except ValueError as exc:
            await send_safe(message, str(exc))
            return
        state = "включён" if updated.enabled else "выключен"
        await send_safe(
            message, f"Утренний дайджест: *{state}* (время `{updated.time_hhmm}`)."
        )

    return router
