"""OpenAI-compatible multi-provider async LLM router with fallback and STT."""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import httpx

from bot.config import Config
from bot.llm._codec import attach_image_to_messages, parse_chat_response
from bot.llm.providers import RouteTarget, build_endpoints, resolve_route
from bot.llm.types import (
    LLMConfigurationError,
    LLMResponse,
    LLMUnavailableError,
)

logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)
logger = logging.getLogger(__name__)

_FALLBACK_STATUSES = frozenset({413, 429, 500, 502, 503, 504})
_WHISPER_MODEL = "whisper-large-v3-turbo"
_OPTIONAL_KEYS = ("chat_template_kwargs", "reasoning_effort", "reasoning_format")


def _parse_retry_after(resp: httpx.Response) -> float | None:
    raw = resp.headers.get("Retry-After", "").strip()
    if not raw:
        return None
    try:
        val = float(raw)
    except ValueError:
        return None
    return val if 0.0 < val <= 2.0 else None


def _strip_rejected_params(payload: dict[str, Any], error_body: str) -> dict[str, Any] | None:
    updated = dict(payload)
    removed = False
    for key in _OPTIONAL_KEYS:
        if key in updated:
            updated.pop(key)
            removed = True
    lowered = error_body.lower()
    if "tools" in updated and ("tool" in lowered or "function" in lowered):
        updated.pop("tools")
        removed = True
    return updated if removed else None


class OpenAICompatRouter:
    """Routes chat, tool-calling, vision, and Groq Whisper across free APIs."""

    def __init__(self, config: Config, client: httpx.AsyncClient | None = None) -> None:
        self._config = config
        self._endpoints = build_endpoints(config)
        self._owns_client = client is None
        self._client = client if client is not None else httpx.AsyncClient(timeout=45.0)

    async def aclose(self) -> None:
        """Close owned `httpx.AsyncClient` instance."""
        if self._owns_client:
            await self._client.aclose()

    @staticmethod
    def _build_payload(
        target: RouteTarget,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        image_data_url: str | None,
        disable_thinking: bool,
    ) -> dict[str, Any]:
        prepared = (
            attach_image_to_messages(messages, image_data_url)
            if image_data_url is not None
            else messages
        )
        payload: dict[str, Any] = {"model": target.model, "messages": prepared}
        if tools:
            payload["tools"] = tools
        if target.provider == "groq":
            if tools or disable_thinking:
                payload["reasoning_format"] = "parsed"
            if disable_thinking:
                payload["reasoning_effort"] = "none"
        elif target.provider == "gemini" and disable_thinking:
            payload["reasoning_effort"] = "none"
        elif target.provider == "nvidia" and disable_thinking:
            payload["chat_template_kwargs"] = {"enable_thinking": False}
        return payload

    async def _post_target(
        self, target: RouteTarget, payload: dict[str, Any]
    ) -> dict[str, Any] | None:
        url = f"{target.base_url}/chat/completions"
        headers = {"Authorization": f"Bearer {target.api_key}"}
        retried_rate = False
        stripped_optional = False

        while True:
            try:
                resp = await self._client.post(url, json=payload, headers=headers)
            except httpx.HTTPError as exc:
                logger.warning(
                    "LLM %s (%s) HTTP client error: %s",
                    target.provider, target.model, type(exc).__name__,
                )
                return None

            if resp.status_code == 200:
                try:
                    data = resp.json()
                except ValueError:
                    logger.warning(
                        "LLM %s (%s) returned invalid JSON", target.provider, target.model
                    )
                    return None
                return data if isinstance(data, dict) else None

            if resp.status_code == 429 and not retried_rate:
                delay = _parse_retry_after(resp)
                if delay is not None:
                    retried_rate = True
                    await asyncio.sleep(delay)
                    continue

            if resp.status_code in _FALLBACK_STATUSES:
                logger.warning(
                    "LLM %s (%s) HTTP %s -> fallback",
                    target.provider, target.model, resp.status_code,
                )
                return None

            if resp.status_code in {400, 422} and not stripped_optional:
                next_payload = _strip_rejected_params(payload, resp.text)
                if next_payload is not None:
                    stripped_optional = True
                    payload = next_payload
                    continue

            logger.warning(
                "LLM %s (%s) failed with HTTP %s",
                target.provider, target.model, resp.status_code,
            )
            return None

    async def chat(
        self,
        messages: list[dict[str, Any]],
        model_override: str | None = None,
        tools: list[dict[str, Any]] | None = None,
        image_data_url: str | None = None,
        disable_thinking: bool = False,
        allow_openrouter_fallback: bool = True,
    ) -> LLMResponse:
        """Send chat completion across resolved fallback chain."""
        targets = resolve_route(
            self._endpoints,
            model_override=model_override,
            default_alias=self._config.default_model,
            is_vision=image_data_url is not None,
            allow_openrouter=allow_openrouter_fallback,
        )
        for target in targets:
            payload = self._build_payload(
                target, messages, tools, image_data_url, disable_thinking
            )
            data = await self._post_target(target, payload)
            if data is not None:
                parsed = parse_chat_response(data, target.provider, target.model)
                if parsed is not None:
                    return parsed
        raise LLMUnavailableError(
            "Все доступные бесплатные модели временно перегружены или недоступны."
        )

    async def transcribe(self, audio_bytes: bytes, filename: str, mime_type: str) -> str:
        """Transcribe voice audio via Groq Whisper API."""
        groq = self._endpoints.get("groq")
        if groq is None or not groq.api_key:
            raise LLMConfigurationError("Для распознавания голоса требуется GROQ_API_KEY.")
        url = f"{groq.base_url}/audio/transcriptions"
        headers = {"Authorization": f"Bearer {groq.api_key}"}
        try:
            resp = await self._client.post(
                url,
                headers=headers,
                data={"model": _WHISPER_MODEL, "response_format": "json"},
                files={"file": (filename, audio_bytes, mime_type)},
            )
        except httpx.HTTPError:
            raise LLMUnavailableError(
                "Не удалось распознать голосовое сообщение (ошибка сети)."
            ) from None
        if resp.status_code != 200:
            raise LLMUnavailableError(f"Ошибка распознавания речи (HTTP {resp.status_code}).")
        try:
            payload = resp.json()
        except ValueError:
            raise LLMUnavailableError("Ошибка формата ответа сервиса распознавания речи.") from None
        if not isinstance(payload, dict):
            raise LLMUnavailableError("Некорректный ответ сервиса распознавания речи.")
        return str(payload.get("text", "")).strip()
