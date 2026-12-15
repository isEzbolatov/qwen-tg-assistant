"""Telegram message splitting and safe Markdown delivery."""

from __future__ import annotations

from aiogram.exceptions import TelegramBadRequest
from aiogram.types import Message


def split_message(text: str, max_len: int = 4000) -> list[str]:
    """Split long replies cleanly on paragraph, line, or word boundaries."""
    if max_len <= 0:
        raise ValueError("max_len must be positive")
    if len(text) <= max_len:
        return [text]

    chunks: list[str] = []
    remaining = text
    min_split = max(1, max_len // 2)
    while len(remaining) > max_len:
        window = remaining[:max_len]
        split_at = -1
        for sep in ("\n\n", "\n", " "):
            pos = window.rfind(sep)
            if pos >= min_split:
                split_at = pos + len(sep)
                break
        if split_at == -1:
            split_at = max_len
        chunk = remaining[:split_at].rstrip()
        if chunk:
            chunks.append(chunk)
        remaining = remaining[split_at:].lstrip()
    if remaining:
        chunks.append(remaining)
    return chunks or [text[:max_len]]


async def send_safe(message: Message, text: str) -> None:
    """Send long text split into chunks with Markdown fallback to plain text."""
    for chunk in split_message(text):
        if not chunk.strip():
            continue
        try:
            await message.answer(chunk, parse_mode="Markdown")
        except TelegramBadRequest:
            await message.answer(chunk, parse_mode=None)
