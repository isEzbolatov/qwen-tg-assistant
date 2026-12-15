"""Prompt builders and response cleanup helpers (thinking tags & JSON extraction)."""

from __future__ import annotations

import re

from bot.storage.models import MemoryRecord

_THINK_PAIR_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)
_THINK_UNCLOSED_RE = re.compile(r"<think>.*$", re.DOTALL | re.IGNORECASE)
_CATEGORY_HEADERS = (
    ("rule", "## Правила и предпочтения пользователя (соблюдай строго)"),
    ("fact", "## Факты о пользователе"),
    ("knowledge", "## Изученные знания и заметки"),
)


def strip_thinking(text: str) -> str:
    """Remove `<think>...</think>` reasoning blocks and trailing unclosed tags."""
    cleaned = _THINK_PAIR_RE.sub("", text)
    cleaned = _THINK_UNCLOSED_RE.sub("", cleaned)
    return cleaned.strip()


def extract_json_object(raw: str) -> str:
    """Strip thinking tags and optional Markdown fences, then slice outer `{...}`."""
    cleaned = strip_thinking(raw)
    if cleaned.startswith("```"):
        lines = cleaned.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        cleaned = "\n".join(lines).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end >= start:
        return cleaned[start : end + 1]
    return cleaned


def build_system_prompt(
    memories: list[MemoryRecord],
    timezone_name: str,
    now_local_iso: str,
) -> str:
    """Build assistant system prompt capped to recent memories within free TPM limits."""
    recent_memories = memories[-50:]
    grouped: dict[str, list[str]] = {"rule": [], "fact": [], "knowledge": []}
    for mem in recent_memories:
        text = mem.content.strip()[:500]
        if text and mem.category in grouped:
            grouped[mem.category].append(f"- {text}")

    sections = [
        "Ты — персональный ИИ-помощник пользователя в Telegram.",
        "Общайся естественно, полезно и по делу. По умолчанию отвечай на русском языке.",
        f"Текущее локальное время пользователя: {now_local_iso} (часовой пояс: {timezone_name}).",
        "Учитывай долговременную память ниже, но не пересказывай её без необходимости.",
    ]
    for cat, header in _CATEGORY_HEADERS:
        if grouped[cat]:
            sections.append(f"{header}\n" + "\n".join(grouped[cat]))
    return "\n\n".join(sections)


def build_extraction_prompt(
    user_text: str,
    assistant_text: str,
    existing_memories: list[MemoryRecord],
) -> str:
    """Build JSON-only extraction prompt for background memory updates."""
    recent = existing_memories[-50:]
    if recent:
        existing_block = "\n".join(
            f"- id={m.id} [{m.category}]: {m.content[:500]}" for m in recent
        )
    else:
        existing_block = "(память пока пуста)"

    return (
        "Проанализируй диалог и верни СТРОГО ОДИН JSON-объект без пояснений и без ```:\n"
        '{"add": [{"category": "rule" | "fact" | "knowledge", "content": "..."}], '
        '"delete_ids": []}\n\n'
        "Правила:\n"
        "1. Сохраняй только устойчивые правила ('rule'), факты/проекты ('fact') "
        "и важные знания ('knowledge').\n"
        "2. Игнорируй приветствия, светскую болтовню и одноразовые вопросы.\n"
        "3. Не дублируй текущую память; если новый факт отменяет старый — укажи id в delete_ids.\n"
        "4. Формулируй кратко (1 предложение) на русском языке.\n\n"
        f"Текущая память:\n{existing_block}\n\n"
        f"Пользователь: {user_text[:1500]}\n"
        f"Ассистент: {assistant_text[:1500]}"
    )
