"""Assistant orchestration service for dialog, voice, and vision turns."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from bot.config import Config
from bot.llm import types as llm
from bot.services._media import BackgroundTaskSet, encode_photo_data_url, voice_filename
from bot.services._schedule_parse import resolve_zone
from bot.services._tools import build_tools_schema, run_tool_loop
from bot.services.memory import MemoryService
from bot.services.scheduler import SchedulerService
from bot.services.search import SearchService
from bot.storage.base import Storage

MODEL_ALIASES: tuple[str, ...] = (
    "qwen4", "qwen3.8", "gemini", "ultra", "nemotron", "gemma", "default",
)
_SETTING_MODEL = "model"
_SETTING_TIMEZONE = "timezone"
_MAX_MODEL_LEN = 120
_MAX_USER_TEXT_LEN = 12_000
_VOICE_PREFIX = "[Голосовое сообщение] "
_EMPTY_REPLY_FALLBACK = "Не удалось сформировать ответ. Попробуй переформулировать запрос."


class AssistantError(RuntimeError):
    """User-facing assistant failure without leaking internal details."""


class VoiceUnavailableError(AssistantError):
    """Raised when voice transcription is unavailable or fails."""


class AssistantService:
    """Facade coordinating dialog history, memory, model selection, and LLM inference."""

    def __init__(
        self,
        storage: Storage,
        router: llm.LLMRouter,
        memory: MemoryService,
        config: Config,
        *,
        search: SearchService | None = None,
        scheduler: SchedulerService | None = None,
    ) -> None:
        self._storage = storage
        self._router = router
        self._memory = memory
        self._config = config
        self._search = search
        self._scheduler = scheduler
        self._bg_tasks = BackgroundTaskSet()

    async def get_active_model(self, user_id: int) -> str:
        """Return active model alias/id for `user_id` or default configured model."""
        saved = await self._storage.get_setting(user_id, _SETTING_MODEL)
        return (saved or "").strip() or self._config.default_model

    async def set_active_model(self, user_id: int, model_name: str) -> str:
        """Validate and persist active model override (`default` resets to global default)."""
        cleaned = model_name.strip()
        if not cleaned or len(cleaned) > _MAX_MODEL_LEN or any(ch.isspace() for ch in cleaned):
            raise ValueError("Модель должна быть без пробелов и длиной от 1 до 120 символов.")
        value = "" if cleaned.lower() == "default" else cleaned
        await self._storage.set_setting(user_id, _SETTING_MODEL, value)
        return value or self._config.default_model

    async def reset_dialog(self, user_id: int) -> int:
        """Clear dialog history for `user_id` while preserving long-term memory."""
        return await self._storage.clear_messages(user_id)

    async def drain_background_tasks(self, max_wait_sec: float = 5.0) -> None:
        """Wait for active background learning tasks and cancel remaining on timeout."""
        await self._bg_tasks.drain(max_wait_sec)

    def _schedule_learning(
        self, user_id: int, user_text: str, assistant_text: str, model_override: str | None
    ) -> None:
        if self._config.auto_learn:
            self._bg_tasks.spawn(
                self._memory.learn_from_turn(user_id, user_text, assistant_text, model_override)
            )

    async def _resolve_user_time(self, user_id: int) -> tuple[str, str]:
        saved_tz = await self._storage.get_setting(user_id, _SETTING_TIMEZONE)
        tz_name, tz = resolve_zone(saved_tz, self._config.default_timezone)
        return tz_name, datetime.now(tz).isoformat(timespec="minutes")

    async def _build_messages(self, user_id: int, user_content: str) -> list[dict[str, Any]]:
        memories = await self._memory.list_memories(user_id)
        tz_name, now_iso = await self._resolve_user_time(user_id)
        system_prompt = self._memory.build_system_prompt(memories, tz_name, now_iso)
        history = await self._storage.get_recent_messages(
            user_id, self._config.max_history_messages
        )
        return [
            {"role": "system", "content": system_prompt},
            *(
                {"role": m.role, "content": m.content}
                for m in history
                if m.role in {"user", "assistant"}
            ),
            {"role": "user", "content": user_content},
        ]

    async def _call_llm(
        self,
        messages: list[dict[str, Any]],
        *,
        model_override: str | None,
        tools: list[dict[str, Any]] | None = None,
        image_data_url: str | None = None,
    ) -> llm.LLMResponse:
        try:
            return await self._router.chat(
                messages=messages, model_override=model_override,
                tools=tools, image_data_url=image_data_url,
            )
        except llm.LLMConfigurationError:
            raise AssistantError("Не настроены API-ключи ИИ. Проверь конфигурацию.") from None
        except llm.LLMUnavailableError:
            raise AssistantError(
                "Бесплатные модели перегружены. Попробуй позже или выбери другую через /model."
            ) from None
        except llm.LLMError:
            raise AssistantError("Не удалось получить ответ от ИИ. Попробуй позже.") from None

    async def _generate_and_persist(
        self,
        user_id: int,
        user_text: str,
        *,
        history_text: str | None = None,
        image_data_url: str | None = None,
        allow_tools: bool = True,
    ) -> str:
        prompt_text = user_text.strip()[:_MAX_USER_TEXT_LEN]
        stored_user_text = (history_text.strip() if history_text is not None else prompt_text)[
            :_MAX_USER_TEXT_LEN
        ]
        saved_model = await self._storage.get_setting(user_id, _SETTING_MODEL)
        model_override = (saved_model or "").strip() or None
        working_messages = await self._build_messages(user_id, prompt_text)
        tools = (
            build_tools_schema(
                has_search=self._search is not None, has_scheduler=self._scheduler is not None
            )
            if allow_tools and image_data_url is None
            else []
        )
        if tools:
            resp = await run_tool_loop(
                working_messages, tools=tools,
                call_llm=lambda m, t: self._call_llm(m, model_override=model_override, tools=t),
                user_id=user_id, search=self._search, scheduler=self._scheduler,
            )
        else:
            resp = await self._call_llm(
                working_messages, model_override=model_override, image_data_url=image_data_url
            )
        reply = resp.text.strip() or _EMPTY_REPLY_FALLBACK
        await self._storage.add_message(user_id, "user", stored_user_text)
        await self._storage.add_message(user_id, "assistant", reply)
        self._schedule_learning(user_id, stored_user_text, reply, model_override)
        return reply

    async def search_and_summarize(self, user_id: int, query: str) -> str:
        """Run DuckDuckGo web search and ask the assistant to summarize untrusted snippets."""
        if self._search is None:
            raise AssistantError("Веб-поиск сейчас отключён.")
        cleaned = query.strip()
        if not cleaned:
            raise AssistantError("Укажи поисковый запрос: `/search <что найти>`.")
        results = await self._search.search(cleaned)
        if not results:
            return "По этому запросу ничего не нашлось. Попробуй переформулировать."
        prompt = self._search.build_summary_prompt(cleaned, results)
        return await self._generate_and_persist(
            user_id, prompt, history_text=f"/search {cleaned}", allow_tools=False
        )

    async def reply_text(self, user_id: int, text: str) -> str:
        """Process a plain-text user message and return the assistant reply."""
        cleaned = text.strip()
        if not cleaned:
            raise AssistantError("Пустое сообщение. Напиши текст запроса.")
        return await self._generate_and_persist(user_id, cleaned)

    async def reply_voice(
        self, user_id: int, audio_bytes: bytes, mime_type: str = "audio/ogg"
    ) -> str:
        """Transcribe voice audio and run it through the text assistant pipeline."""
        try:
            transcript = await self._router.transcribe(
                audio_bytes, voice_filename(mime_type), mime_type
            )
        except llm.LLMConfigurationError:
            raise VoiceUnavailableError(
                "Распознавание голосовых недоступно: не задан GROQ_API_KEY."
            ) from None
        except llm.LLMError:
            raise VoiceUnavailableError(
                "Не удалось распознать голосовое сообщение. Напиши текстом."
            ) from None
        cleaned = transcript.strip()
        if not cleaned:
            raise VoiceUnavailableError("Не удалось разобрать речь в голосовом сообщении.")
        return await self._generate_and_persist(user_id, f"{_VOICE_PREFIX}{cleaned}")

    async def reply_photo(
        self, user_id: int, image_bytes: bytes, mime_type: str, caption: str = ""
    ) -> str:
        """Analyze an image via the isolated vision chain while preserving MIME type."""
        if not image_bytes:
            raise AssistantError("Не удалось прочитать изображение.")
        data_url = encode_photo_data_url(image_bytes, mime_type)
        cleaned_caption = caption.strip()
        prompt = cleaned_caption or "Опиши, что на изображении, и помоги разобраться с ним."
        history_text = f"[Фото] {cleaned_caption}" if cleaned_caption else "[Фото]"
        return await self._generate_and_persist(
            user_id, prompt, history_text=history_text, image_data_url=data_url
        )
