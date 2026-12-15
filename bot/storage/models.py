"""Data transfer objects and domain constants for persistent storage."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

VALID_MEMORY_CATEGORIES: frozenset[str] = frozenset({"rule", "fact", "knowledge"})
VALID_REMINDER_INTERVALS: frozenset[str] = frozenset({"daily"})


@dataclass(frozen=True)
class ChatMessage:
    """Single persisted dialog turn."""

    id: int
    user_id: int
    role: str
    content: str
    created_at: datetime


@dataclass(frozen=True)
class MemoryRecord:
    """Long-term user memory item."""

    id: int
    user_id: int
    category: str
    content: str
    created_at: datetime


@dataclass(frozen=True)
class ReminderRecord:
    """Scheduled one-time or recurring reminder."""

    id: int
    user_id: int
    text: str
    run_at_utc: datetime
    rrule_interval: str | None
    created_at: datetime
