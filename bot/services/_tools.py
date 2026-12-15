"""OpenAI-compatible tool definitions and execution helpers for AssistantService."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any

from bot.llm.types import LLMResponse, ToolCall

if TYPE_CHECKING:
    from bot.services.scheduler import SchedulerService
    from bot.services.search import SearchService

_WEB_SEARCH_TOOL: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "web_search",
        "description": "Поиск свежей информации в интернете (новости, цены, погода, факты).",
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Поисковый запрос"},
                "max_results": {"type": "integer", "minimum": 1, "maximum": 5},
            },
            "required": ["query"],
        },
    },
}

_CREATE_REMINDER_TOOL: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "create_reminder",
        "description": "Создать напоминание пользователю (разовое или ежедневное).",
        "parameters": {
            "type": "object",
            "properties": {
                "when": {
                    "type": "string",
                    "description": (
                        "Когда напомнить: 'in 15m', '18:30', 'завтра 09:00', "
                        "'2026-12-20 14:00' или 'daily 09:00'"
                    ),
                },
                "text": {"type": "string", "description": "Текст напоминания"},
            },
            "required": ["when", "text"],
        },
    },
}


def build_tools_schema(*, has_search: bool, has_scheduler: bool) -> list[dict[str, Any]]:
    """Build enabled OpenAI function definitions for the current assistant configuration."""
    tools: list[dict[str, Any]] = []
    if has_search:
        tools.append(_WEB_SEARCH_TOOL)
    if has_scheduler:
        tools.append(_CREATE_REMINDER_TOOL)
    return tools


def assistant_tool_call_message(resp: LLMResponse) -> dict[str, Any]:
    """Serialize assistant tool_calls turn into an OpenAI-compatible chat message."""
    return {
        "role": "assistant",
        "content": resp.text or "",
        "tool_calls": [
            {
                "id": tc.id,
                "type": "function",
                "function": {"name": tc.name, "arguments": tc.arguments_json},
            }
            for tc in resp.tool_calls
        ],
    }


async def execute_tool_call(
    call: ToolCall,
    *,
    user_id: int,
    search: SearchService | None,
    scheduler: SchedulerService | None,
) -> str:
    """Execute one model-requested tool call safely and return plain status/output text."""
    try:
        args = json.loads(call.arguments_json or "{}")
    except json.JSONDecodeError:
        return "Ошибка: некорректный JSON аргументов инструмента."
    if not isinstance(args, dict):
        return "Ошибка: аргументы инструмента должны быть JSON-объектом."

    if call.name == "web_search":
        if search is None:
            return "Веб-поиск отключён."
        query = str(args.get("query") or "").strip()
        if not query:
            return "Ошибка: пустой поисковый запрос."
        raw_limit = args.get("max_results", 5)
        max_results = raw_limit if isinstance(raw_limit, int) else 5
        results = await search.search(query, max_results=max_results)
        return search.format_results_for_prompt(results)

    if call.name == "create_reminder":
        if scheduler is None:
            return "Планировщик напоминаний отключён."
        when_expr = str(args.get("when") or "").strip()
        text = str(args.get("text") or "").strip()
        try:
            rem = await scheduler.schedule_reminder(user_id, when_expr, text)
        except ValueError as exc:
            return f"Не удалось создать напоминание: {exc}"
        tz_name = await scheduler.get_timezone(user_id)
        return (
            f"Напоминание #{rem.id} создано: '{rem.text}' "
            f"(UTC: {rem.run_at_utc.strftime('%Y-%m-%d %H:%M')}, пояс {tz_name})."
        )

    return f"Неизвестный инструмент: {call.name}"


async def run_tool_loop(
    messages: list[dict[str, Any]],
    *,
    tools: list[dict[str, Any]],
    call_llm: Callable[[list[dict[str, Any]], list[dict[str, Any]] | None], Awaitable[LLMResponse]],
    user_id: int,
    search: SearchService | None,
    scheduler: SchedulerService | None,
    max_iterations: int = 2,
) -> LLMResponse:
    """Execute bounded tool-call iterations on a per-request message list."""
    resp = await call_llm(messages, tools or None)
    for _ in range(max_iterations):
        if not resp.tool_calls:
            return resp
        messages.append(assistant_tool_call_message(resp))
        for tc in resp.tool_calls:
            tool_out = await execute_tool_call(
                tc, user_id=user_id, search=search, scheduler=scheduler
            )
            messages.append({"role": "tool", "tool_call_id": tc.id, "content": tool_out})
        resp = await call_llm(messages, tools or None)
    if resp.tool_calls and not resp.text.strip():
        return await call_llm(messages, None)
    return resp
