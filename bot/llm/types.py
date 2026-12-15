"""Contracts, DTOs, and domain exceptions for LLM routing."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol


class LLMError(RuntimeError):
    """Base error for LLM routing and inference failures."""


class LLMConfigurationError(LLMError):
    """Raised when required provider API keys are missing."""


class LLMUnavailableError(LLMError):
    """Raised when all candidate providers in the route fail."""


@dataclass(frozen=True)
class ToolCall:
    """Normalized OpenAI-compatible function tool call."""

    id: str
    name: str
    arguments_json: str


@dataclass(frozen=True)
class LLMResponse:
    """Unified completion output returned by `LLMRouter.chat`."""

    text: str
    tool_calls: list[ToolCall]
    provider: str
    model: str


class LLMRouter(Protocol):
    """Protocol implemented by LLM inference routers."""

    async def chat(
        self,
        messages: list[dict[str, Any]],
        model_override: str | None = None,
        tools: list[dict[str, Any]] | None = None,
        image_data_url: str | None = None,
        disable_thinking: bool = False,
        allow_openrouter_fallback: bool = True,
    ) -> LLMResponse: ...

    async def transcribe(self, audio_bytes: bytes, filename: str, mime_type: str) -> str: ...

    async def aclose(self) -> None: ...
