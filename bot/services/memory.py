"""Long-term memory management and background fact extraction."""

from __future__ import annotations

import logging
from typing import Literal

from pydantic import BaseModel, Field, ValidationError

from bot.config import Config
from bot.llm.prompts import build_extraction_prompt, build_system_prompt, extract_json_object
from bot.llm.types import LLMConfigurationError, LLMError, LLMRouter
from bot.storage.base import Storage
from bot.storage.models import MemoryRecord

logger = logging.getLogger(__name__)
_MAX_MEMORY_LEN = 500
_MIN_LEARN_TEXT_LEN = 12


class _MemoryItem(BaseModel):
    category: Literal["rule", "fact", "knowledge"]
    content: str


class _MemoryDelta(BaseModel):
    add: list[_MemoryItem] = Field(default_factory=list)
    delete_ids: list[int] = Field(default_factory=list)


class MemoryService:
    """Service managing user long-term memory and safe background learning."""

    def __init__(self, storage: Storage, router: LLMRouter, config: Config) -> None:
        self._storage = storage
        self._router = router
        self._config = config

    async def remember(self, user_id: int, category: str, content: str) -> int:
        """Persist a bounded memory entry for `user_id`."""
        cleaned = content.strip()[:_MAX_MEMORY_LEN]
        return await self._storage.add_memory(user_id, category, cleaned)

    async def list_memories(self, user_id: int) -> list[MemoryRecord]:
        """Return all long-term memories owned by `user_id`."""
        return await self._storage.list_memories(user_id)

    async def forget(self, user_id: int, memory_id: int) -> bool:
        """Delete a single memory entry owned by `user_id`."""
        return await self._storage.delete_memory(user_id, memory_id)

    async def clear_memories(self, user_id: int) -> int:
        """Delete all long-term memories owned by `user_id`."""
        return await self._storage.clear_memories(user_id)

    @staticmethod
    def build_system_prompt(
        memories: list[MemoryRecord], timezone_name: str, now_local_iso: str
    ) -> str:
        """Build system instructions enriched with user memories and local time."""
        return build_system_prompt(memories, timezone_name, now_local_iso)

    async def learn_from_turn(
        self,
        user_id: int,
        user_text: str,
        assistant_text: str,
        model_override: str | None = None,
    ) -> None:
        """Extract durable facts/rules in background without draining OpenRouter quota."""
        if not self._config.auto_learn or len(user_text.strip()) < _MIN_LEARN_TEXT_LEN:
            return
        existing = await self._storage.list_memories(user_id)
        prompt = build_extraction_prompt(user_text, assistant_text, existing)
        try:
            try:
                resp = await self._router.chat(
                    messages=[{"role": "user", "content": prompt}],
                    model_override=model_override,
                    disable_thinking=True,
                    allow_openrouter_fallback=False,
                )
            except LLMConfigurationError:
                if not model_override:
                    raise
                resp = await self._router.chat(
                    messages=[{"role": "user", "content": prompt}],
                    model_override=None,
                    disable_thinking=True,
                    allow_openrouter_fallback=False,
                )
            delta = _MemoryDelta.model_validate_json(extract_json_object(resp.text))
        except (LLMError, ValidationError, ValueError) as exc:
            logger.debug("Skipping background memory extraction: %s", exc)
            return
        for mem_id in delta.delete_ids:
            await self._storage.delete_memory(user_id, mem_id)
        for item in delta.add:
            cleaned = item.content.strip()[:_MAX_MEMORY_LEN]
            if cleaned:
                await self._storage.add_memory(user_id, item.category, cleaned)
