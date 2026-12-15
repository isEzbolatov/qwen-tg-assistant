"""aiohttp web server exposing `/webhook`, `/health`, and async `202 /tick`."""

from __future__ import annotations

import asyncio
import hmac
import logging

from aiogram import Bot, Dispatcher
from aiogram.webhook.aiohttp_server import SimpleRequestHandler, setup_application
from aiohttp import web

from bot.config import Config
from bot.services import Notifier, SchedulerService

logger = logging.getLogger(__name__)


def _extract_tick_token(request: web.Request) -> str | None:
    """Read tick secret strictly from request headers (query parameters ignored)."""
    direct = request.headers.get("X-Tick-Secret")
    if direct is not None:
        cleaned = direct.strip()
        return cleaned or None
    auth = request.headers.get("Authorization")
    if auth and auth.lower().startswith("bearer "):
        cleaned = auth[7:].strip()
        return cleaned or None
    return None


def _is_tick_authorized(request: web.Request, expected_secret: str) -> bool:
    provided = _extract_tick_token(request)
    if not expected_secret or provided is None:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected_secret.encode("utf-8"))


def create_web_app(
    config: Config,
    dp: Dispatcher,
    bot: Bot,
    scheduler: SchedulerService,
    notifier: Notifier,
    bg_tasks: set[asyncio.Task[None]],
) -> web.Application:
    """Build aiohttp application with healthcheck, non-blocking `/tick`, and webhook."""
    app = web.Application()
    active_tick: asyncio.Task[None] | None = None

    async def handle_health(_: web.Request) -> web.Response:
        return web.json_response({"status": "ok"}, status=200)

    async def handle_tick(request: web.Request) -> web.Response:
        nonlocal active_tick
        if not _is_tick_authorized(request, config.tick_secret):
            return web.json_response({"status": "unauthorized"}, status=401)
        if active_tick is not None and not active_tick.done():
            return web.json_response({"status": "already_running"}, status=202)

        async def _run_tick() -> None:
            try:
                await scheduler.run_due_jobs(notifier)
            except Exception as exc:
                logger.warning("Background scheduler tick failed: %s", exc)

        task = asyncio.create_task(_run_tick())
        active_tick = task
        bg_tasks.add(task)

        def _cleanup(done_task: asyncio.Task[None]) -> None:
            nonlocal active_tick
            bg_tasks.discard(done_task)
            if active_tick is done_task:
                active_tick = None

        task.add_done_callback(_cleanup)
        return web.json_response({"status": "accepted"}, status=202)

    app.router.add_get("/health", handle_health)
    app.router.add_get("/tick", handle_tick)
    app.router.add_post("/tick", handle_tick)

    setup_application(app, dp, bot=bot)
    SimpleRequestHandler(
        dispatcher=dp,
        bot=bot,
        secret_token=config.webhook_secret,
        handle_in_background=True,
    ).register(app, path=config.webhook_path)
    return app
