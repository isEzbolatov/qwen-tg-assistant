"""Voice filename, image MIME/base64 helpers, and tracked background tasks."""

from __future__ import annotations

import asyncio
import base64
import logging
from collections.abc import Coroutine
from typing import Any

logger = logging.getLogger(__name__)

_VOICE_FILENAMES = {
    "audio/ogg": "voice.ogg",
    "audio/opus": "voice.ogg",
    "audio/mpeg": "voice.mp3",
    "audio/mp3": "voice.mp3",
    "audio/mp4": "voice.m4a",
    "audio/m4a": "voice.m4a",
    "audio/wav": "voice.wav",
    "audio/x-wav": "voice.wav",
}


def voice_filename(mime_type: str) -> str:
    """Map an audio MIME type to a compatible filename extension for Whisper."""
    return _VOICE_FILENAMES.get(mime_type.split(";", 1)[0].strip().lower(), "voice.ogg")


def encode_photo_data_url(image_bytes: bytes, mime_type: str) -> str:
    """Encode image bytes as a `data:image/...;base64,...` URL preserving real MIME type."""
    cleaned = mime_type.split(";", 1)[0].strip().lower()
    safe_mime = cleaned if cleaned.startswith("image/") else "image/jpeg"
    return f"data:{safe_mime};base64,{base64.b64encode(image_bytes).decode('ascii')}"


class BackgroundTaskSet:
    """Tracks background coroutines so errors are logged and shutdown drains cleanly."""

    def __init__(self) -> None:
        self._tasks: set[asyncio.Task[None]] = set()

    def spawn(self, coro: Coroutine[Any, Any, None]) -> None:
        """Schedule `coro` and track completion."""
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._on_done)

    def _on_done(self, task: asyncio.Task[None]) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and (exc := task.exception()) is not None:
            logger.warning("Background task failed: %s", exc)

    async def drain(self, max_wait_sec: float = 5.0) -> None:
        """Wait up to `max_wait_sec` for pending tasks and cancel leftovers."""
        if not self._tasks:
            return
        _, pending = await asyncio.wait(list(self._tasks), timeout=max_wait_sec)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
