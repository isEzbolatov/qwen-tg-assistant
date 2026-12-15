"""Core Telegram slash command handlers."""

from __future__ import annotations

from aiogram import Router
from aiogram.filters import Command, CommandObject, CommandStart
from aiogram.types import Message

from bot.config import Config
from bot.services import MODEL_ALIASES, AssistantService, MemoryService
from bot.telegram.auth import authorize_message
from bot.telegram.formatting import send_safe

_MEMORY_PREFIXES: tuple[tuple[str, str], ...] = (
    ("rule:", "rule"),
    ("правило:", "rule"),
    ("knowledge:", "knowledge"),
    ("знание:", "knowledge"),
    ("fact:", "fact"),
    ("факт:", "fact"),
)
_CATEGORY_LABELS = {"rule": "правило", "fact": "факт", "knowledge": "знание"}


def _parse_remember_args(raw: str) -> tuple[str, str]:
    cleaned = raw.strip()
    lowered = cleaned.lower()
    for prefix, category in _MEMORY_PREFIXES:
        if lowered.startswith(prefix):
            return category, cleaned[len(prefix) :].strip()
    return "fact", cleaned


def create_commands_router(
    config: Config,
    assistant: AssistantService,
    memory: MemoryService,
) -> Router:
    """Build router for `/start`, `/help`, memory, dialog reset, and model commands."""
    router = Router(name="commands")

    @router.message(CommandStart())
    async def cmd_start(message: Message) -> None:
        if await authorize_message(message, config) is None:
            return
        await send_safe(
            message,
            "Привет! Я твой личный ИИ-помощник на Qwen с долгой памятью.\n"
            "Пиши текстом, отправляй голосовые или фото — разберёмся вместе.\n\n"
            "Список команд: /help",
        )

    @router.message(Command("help"))
    async def cmd_help(message: Message) -> None:
        if await authorize_message(message, config) is None:
            return
        await send_safe(
            message,
            "*Доступные команды:*\n"
            "/remember `<текст>` — запомнить факт (или `rule: ...`, `knowledge: ...`)\n"
            "/memory — показать долговременную память\n"
            "/forget `<id | all>` — удалить запись памяти или очистить всю память\n"
            "/reset — очистить историю текущего диалога (память сохраняется)\n"
            "/model `[алиас | default]` — посмотреть или сменить модель ИИ\n"
            "/search `<запрос>` — поиск в интернете со сводкой\n"
            "/remind `<когда> | <текст>` — создать напоминание (`15m`, `18:30`, `daily 09:00`)\n"
            "/reminders — список активных напоминаний\n"
            "/delremind `<id>` — удалить напоминание\n"
            "/tz `[пояс]` — часовой пояс (`Europe/Moscow`, `UTC+3`)\n"
            "/digest `[HH:MM | on | off]` — настройка утреннего дайджеста\n\n"
            "Также можно присылать голосовые сообщения (до 20 МБ) и фото с подписью (до 10 МБ).",
        )

    @router.message(Command("remember"))
    async def cmd_remember(message: Message, command: CommandObject) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        raw = (command.args or "").strip()
        if not raw:
            await send_safe(
                message,
                "Укажи, что запомнить: `/remember Я живу в Москве` "
                "или `/remember rule: Отвечай кратко`.",
            )
            return
        category, content = _parse_remember_args(raw)
        if not content:
            await send_safe(message, "Текст после префикса не должен быть пустым.")
            return
        mem_id = await memory.remember(user_id, category, content)
        label = _CATEGORY_LABELS.get(category, category)
        await send_safe(message, f"Запомнил ({label}, #{mem_id}): {content}")

    @router.message(Command("memory"))
    async def cmd_memory(message: Message) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        items = await memory.list_memories(user_id)
        if not items:
            await send_safe(
                message,
                "Долговременная память пока пуста. Добавь факт командой `/remember ...`.",
            )
            return
        lines = ["*Долговременная память:*"]
        for item in items:
            label = _CATEGORY_LABELS.get(item.category, item.category)
            lines.append(f"`#{item.id}` [{label}] {item.content}")
        await send_safe(message, "\n".join(lines))

    @router.message(Command("forget"))
    async def cmd_forget(message: Message, command: CommandObject) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        arg = (command.args or "").strip()
        if not arg:
            await send_safe(message, "Использование: `/forget <id>` или `/forget all`.")
            return
        if arg.lower() == "all":
            removed = await memory.clear_memories(user_id)
            await send_safe(message, f"Очищено записей памяти: {removed}.")
            return
        try:
            mem_id = int(arg.lstrip("#"))
        except ValueError:
            await send_safe(message, "Укажи числовой ID (например `/forget 3`) или `/forget all`.")
            return
        deleted = await memory.forget(user_id, mem_id)
        if deleted:
            await send_safe(message, f"Запись `#{mem_id}` удалена.")
        else:
            await send_safe(message, f"Запись `#{mem_id}` не найдена.")

    @router.message(Command("reset"))
    async def cmd_reset(message: Message) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        deleted = await assistant.reset_dialog(user_id)
        await send_safe(
            message,
            f"История диалога очищена (удалено сообщений: {deleted}). Память сохранена.",
        )

    @router.message(Command("model"))
    async def cmd_model(message: Message, command: CommandObject) -> None:
        user_id = await authorize_message(message, config)
        if user_id is None:
            return
        arg = (command.args or "").strip()
        aliases = ", ".join(f"`{a}`" for a in MODEL_ALIASES)
        if not arg:
            current = await assistant.get_active_model(user_id)
            await send_safe(
                message,
                f"Текущая модель: `{current}`\nДоступные алиасы: {aliases}\n"
                "Сменить: `/model qwen3.8` или `/model default`.",
            )
            return
        try:
            chosen = await assistant.set_active_model(user_id, arg)
        except ValueError as exc:
            await send_safe(message, str(exc))
            return
        await send_safe(message, f"Активная модель переключена на `{chosen}`.")

    return router
