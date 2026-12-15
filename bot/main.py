"""Application composition root for strict `polling` and `webhook` runtimes."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass

from aiogram import Bot, Dispatcher
from aiogram.exceptions import TelegramBadRequest
from aiohttp import web

from bot.config import Config, load_config
from bot.llm import OpenAICompatRouter
from bot.services import (
    AssistantService,
    MemoryService,
    Notifier,
    SchedulerService,
    SearchService,
)
from bot.storage import Storage, create_storage
from bot.telegram import (
    create_chat_router,
    create_commands_router,
    create_scheduler_commands_router,
    split_message,
)
from bot.web import create_web_app

logger = logging.getLogger(__name__)
_POLL_SCHEDULER_INTERVAL_SEC = 60.0


def _configure_logging() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
    )
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)


async def _drain_tasks(tasks: set[asyncio.Task[None]], max_wait_sec: float = 5.0) -> None:
    if not tasks:
        return
    _, pending = await asyncio.wait(list(tasks), timeout=max_wait_sec)
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)


def _build_notifier(bot: Bot) -> Notifier:
    async def _notify(user_id: int, text: str) -> None:
        for chunk in split_message(text):
            if not chunk.strip():
                continue
            try:
                await bot.send_message(chat_id=user_id, text=chunk, parse_mode="Markdown")
            except TelegramBadRequest:
                await bot.send_message(chat_id=user_id, text=chunk, parse_mode=None)

    return _notify


@dataclass
class AppRuntime:
    """Assembled dependency graph and lifecycle controls."""

    config: Config
    storage: Storage
    router: OpenAICompatRouter
    memory: MemoryService
    search: SearchService
    scheduler: SchedulerService
    assistant: AssistantService
    bot: Bot
    dp: Dispatcher
    notifier: Notifier
    bg_tasks: set[asyncio.Task[None]]
    stop_event: asyncio.Event


def build_runtime(config: Config) -> AppRuntime:
    """Wire storage, LLM router, services, aiogram dispatcher, and lifecycle hooks."""
    storage = create_storage(config)
    router = OpenAICompatRouter(config)
    memory = MemoryService(storage, router, config)
    search = SearchService()
    scheduler = SchedulerService(storage, router, config)
    assistant = AssistantService(
        storage, router, memory, config, search=search, scheduler=scheduler
    )
    bot = Bot(token=config.telegram_bot_token)
    dp = Dispatcher()
    notifier = _build_notifier(bot)
    bg_tasks: set[asyncio.Task[None]] = set()
    stop_event = asyncio.Event()

    dp.include_router(create_commands_router(config, assistant, memory))
    dp.include_router(create_scheduler_commands_router(config, assistant, scheduler))
    dp.include_router(create_chat_router(config, assistant))

    async def _polling_scheduler_loop() -> None:
        while not stop_event.is_set():
            try:
                await scheduler.run_due_jobs(notifier)
            except Exception as exc:
                logger.warning("Local scheduler iteration failed: %s", exc)
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=_POLL_SCHEDULER_INTERVAL_SEC)
            except TimeoutError:
                continue

    @dp.startup()
    async def on_startup() -> None:
        await storage.init()
        await scheduler.warm_cache()
        if config.bot_mode == "webhook":
            webhook_url = f"{config.webhook_base_url}{config.webhook_path}"
            await bot.set_webhook(
                url=webhook_url,
                secret_token=config.webhook_secret,
                drop_pending_updates=False,
            )
            logger.info("Webhook configured at %s", config.webhook_path)
        else:
            await bot.delete_webhook(drop_pending_updates=False)
            task = asyncio.create_task(_polling_scheduler_loop())
            bg_tasks.add(task)
            task.add_done_callback(bg_tasks.discard)
            logger.info("Polling runtime started")

    @dp.shutdown()
    async def on_shutdown() -> None:
        stop_event.set()
        try:
            await assistant.drain_background_tasks()
        finally:
            try:
                await _drain_tasks(bg_tasks)
            finally:
                try:
                    await router.aclose()
                finally:
                    try:
                        await storage.close()
                    finally:
                        await bot.session.close()

    return AppRuntime(
        config=config,
        storage=storage,
        router=router,
        memory=memory,
        search=search,
        scheduler=scheduler,
        assistant=assistant,
        bot=bot,
        dp=dp,
        notifier=notifier,
        bg_tasks=bg_tasks,
        stop_event=stop_event,
    )


def main() -> None:
    """Entrypoint starting either aiohttp webhook server or Telegram polling."""
    _configure_logging()
    config = load_config()
    runtime = build_runtime(config)
    if config.bot_mode == "webhook":
        app = create_web_app(
            config,
            runtime.dp,
            runtime.bot,
            runtime.scheduler,
            runtime.notifier,
            runtime.bg_tasks,
        )
        web.run_app(app, host="0.0.0.0", port=config.port, access_log=None)
    else:
        asyncio.run(runtime.dp.start_polling(runtime.bot))


if __name__ == "__main__":
    main()
