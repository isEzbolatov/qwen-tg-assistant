"""Application configuration loaded from environment variables."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from dotenv import load_dotenv

BotMode = Literal["polling", "webhook"]

_VALID_MODES: frozenset[str] = frozenset({"polling", "webhook"})
_WEBHOOK_SECRET_RE = re.compile(r"^[A-Za-z0-9_-]{1,256}$")
_DIGEST_TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$", re.ASCII)


def _parse_bool(value: str | None, default: bool) -> bool:
    if value is None or not value.strip():
        return default
    normalized = value.strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    raise ValueError(f"Invalid boolean value: {value!r}")


def _parse_int(value: str | None, default: int, name: str, *, min_val: int, max_val: int) -> int:
    raw = (value or "").strip()
    if not raw:
        return default
    try:
        parsed = int(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer, got {raw!r}") from exc
    if parsed < min_val or parsed > max_val:
        raise ValueError(f"{name} must be between {min_val} and {max_val}, got {parsed}")
    return parsed


def _parse_user_ids(value: str | None) -> frozenset[int]:
    if not value or not value.strip():
        return frozenset()
    ids: set[int] = set()
    for part in value.split(","):
        item = part.strip()
        if not item:
            continue
        try:
            ids.add(int(item))
        except ValueError as exc:
            raise ValueError(f"ALLOWED_USER_IDS must contain integers, got {item!r}") from exc
    return frozenset(ids)


@dataclass(frozen=True)
class Config:
    """Validated runtime configuration for the Telegram assistant."""

    telegram_bot_token: str
    allowed_user_ids: frozenset[int]
    dev_allow_setup: bool = False
    bot_mode: BotMode = "polling"
    webhook_base_url: str = ""
    webhook_path: str = "/webhook"
    webhook_secret: str = ""
    tick_secret: str = ""
    port: int = 8080
    database_url: str = ""
    sqlite_path: str = "data/assistant.db"
    nvidia_api_key: str = ""
    groq_api_key: str = ""
    gemini_api_key: str = ""
    openrouter_api_key: str = ""
    default_model: str = "qwen4"
    max_history_messages: int = 20
    auto_learn: bool = True
    default_timezone: str = "Europe/Moscow"
    default_digest_time: str = "09:00"


def load_config(env_path: str | Path | None = None, *, load_env_file: bool = True) -> Config:
    """Load and validate configuration from environment variables and optional `.env`."""
    if env_path is not None:
        load_dotenv(dotenv_path=env_path, override=True)
    elif load_env_file:
        load_dotenv()

    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        raise ValueError("TELEGRAM_BOT_TOKEN is required.")

    raw_mode = (os.getenv("BOT_MODE", "polling").strip() or "polling").lower()
    if raw_mode not in _VALID_MODES:
        raise ValueError(f"BOT_MODE must be 'polling' or 'webhook', got {raw_mode!r}")
    bot_mode: BotMode = "webhook" if raw_mode == "webhook" else "polling"

    allowed_user_ids = _parse_user_ids(os.getenv("ALLOWED_USER_IDS"))
    dev_allow_setup = _parse_bool(os.getenv("DEV_ALLOW_SETUP"), default=False)
    webhook_base_url = os.getenv("WEBHOOK_BASE_URL", "").strip().rstrip("/")
    raw_path = os.getenv("WEBHOOK_PATH", "/webhook").strip() or "/webhook"
    webhook_path = raw_path if raw_path.startswith("/") else f"/{raw_path}"
    webhook_secret = os.getenv("WEBHOOK_SECRET", "").strip()
    tick_secret = os.getenv("TICK_SECRET", "").strip()

    if bot_mode == "webhook":
        if not allowed_user_ids:
            raise ValueError("ALLOWED_USER_IDS cannot be empty when BOT_MODE=webhook.")
        parsed_url = urlsplit(webhook_base_url)
        if parsed_url.scheme != "https" or not parsed_url.netloc:
            raise ValueError("WEBHOOK_BASE_URL must be a valid https:// URL when BOT_MODE=webhook.")
        if not _WEBHOOK_SECRET_RE.fullmatch(webhook_secret):
            raise ValueError("WEBHOOK_SECRET must match ^[A-Za-z0-9_-]{1,256}$ in webhook mode.")
        if not tick_secret:
            raise ValueError("TICK_SECRET is required when BOT_MODE=webhook.")
    elif not allowed_user_ids and not dev_allow_setup:
        raise ValueError(
            "ALLOWED_USER_IDS is required unless DEV_ALLOW_SETUP=true in polling mode."
        )

    default_timezone = os.getenv("DEFAULT_TIMEZONE", "Europe/Moscow").strip() or "Europe/Moscow"
    try:
        ZoneInfo(default_timezone)
    except ZoneInfoNotFoundError as exc:
        raise ValueError(f"Invalid DEFAULT_TIMEZONE: {default_timezone!r}") from exc

    default_digest_time = os.getenv("DEFAULT_DIGEST_TIME", "09:00").strip() or "09:00"
    if not _DIGEST_TIME_RE.fullmatch(default_digest_time):
        raise ValueError(f"DEFAULT_DIGEST_TIME must be HH:MM, got {default_digest_time!r}")

    return Config(
        telegram_bot_token=token,
        allowed_user_ids=allowed_user_ids,
        dev_allow_setup=dev_allow_setup,
        bot_mode=bot_mode,
        webhook_base_url=webhook_base_url,
        webhook_path=webhook_path,
        webhook_secret=webhook_secret,
        tick_secret=tick_secret,
        port=_parse_int(os.getenv("PORT"), 8080, "PORT", min_val=1, max_val=65535),
        database_url=os.getenv("DATABASE_URL", "").strip(),
        sqlite_path=os.getenv("SQLITE_PATH", "data/assistant.db").strip() or "data/assistant.db",
        nvidia_api_key=os.getenv("NVIDIA_API_KEY", "").strip(),
        groq_api_key=os.getenv("GROQ_API_KEY", "").strip(),
        gemini_api_key=os.getenv("GEMINI_API_KEY", "").strip(),
        openrouter_api_key=os.getenv("OPENROUTER_API_KEY", "").strip(),
        default_model=os.getenv("DEFAULT_MODEL", "qwen4").strip() or "qwen4",
        max_history_messages=_parse_int(
            os.getenv("MAX_HISTORY_MESSAGES"), 20, "MAX_HISTORY_MESSAGES", min_val=1, max_val=200
        ),
        auto_learn=_parse_bool(os.getenv("AUTO_LEARN"), default=True),
        default_timezone=default_timezone,
        default_digest_time=default_digest_time,
    )
