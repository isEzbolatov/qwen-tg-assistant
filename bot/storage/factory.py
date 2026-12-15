"""Storage backend factory selecting PostgreSQL or SQLite by configuration."""

from __future__ import annotations

from bot.config import Config
from bot.storage.base import Storage
from bot.storage.postgres import PostgresStorage
from bot.storage.sqlite import SQLiteStorage


def create_storage(config: Config) -> Storage:
    """Instantiate `PostgresStorage` when `database_url` is set, else `SQLiteStorage`."""
    if config.database_url:
        return PostgresStorage(config.database_url)
    return SQLiteStorage(config.sqlite_path)
