"""Payload encoding (Vision attachments) and OpenAI response parsing helpers."""

from __future__ import annotations

import copy
import json
from typing import Any

from bot.llm.prompts import strip_thinking
from bot.llm.types import LLMResponse, ToolCall


def attach_image_to_messages(
    messages: list[dict[str, Any]], image_data_url: str
) -> list[dict[str, Any]]:
    """Attach `image_data_url` to the last user message without mutating the input list."""
    cloned = copy.deepcopy(messages)
    for msg in reversed(cloned):
        if msg.get("role") == "user":
            content = msg.get("content")
            parts: list[dict[str, Any]] = []
            if isinstance(content, list):
                parts.extend(content)
            elif content is not None:
                text = str(content).strip()
                if text:
                    parts.append({"type": "text", "text": text})
            parts.append({"type": "image_url", "image_url": {"url": image_data_url}})
            msg["content"] = parts
            return cloned
    cloned.append({
        "role": "user",
        "content": [{"type": "image_url", "image_url": {"url": image_data_url}}],
    })
    return cloned


def parse_chat_response(data: dict[str, Any], provider: str, model: str) -> LLMResponse | None:
    """Parse OpenAI-compatible JSON payload into `LLMResponse` or None on empty/invalid."""
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return None
    msg = choices[0].get("message")
    if not isinstance(msg, dict):
        return None
    raw_content = msg.get("content")
    text = strip_thinking(str(raw_content)) if raw_content is not None else ""

    calls: list[ToolCall] = []
    raw_calls = msg.get("tool_calls")
    if isinstance(raw_calls, list):
        for idx, tc in enumerate(raw_calls):
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function")
            if not isinstance(fn, dict):
                continue
            name = str(fn.get("name", "")).strip()
            if not name:
                continue
            raw_args = fn.get("arguments")
            if isinstance(raw_args, dict):
                args_json = json.dumps(raw_args, ensure_ascii=False)
            elif isinstance(raw_args, str) and raw_args.strip():
                args_json = raw_args
            else:
                args_json = "{}"
            calls.append(
                ToolCall(id=str(tc.get("id") or f"call_{idx}"), name=name, arguments_json=args_json)
            )

    if not text and not calls:
        return None
    return LLMResponse(text=text, tool_calls=calls, provider=provider, model=model)
