"""Unit tests for OpenAICompatRouter fallback, Groq tools/Whisper, and MemoryService."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from bot.config import load_config
from bot.llm import (
    LLMConfigurationError,
    LLMRouter,
    LLMUnavailableError,
    OpenAICompatRouter,
    strip_thinking,
)
from bot.services import MemoryService
from bot.storage import SQLiteStorage


def _make_config(
    monkeypatch: pytest.MonkeyPatch,
    *,
    nvidia: str = "nv-test",
    groq: str = "gr-test",
    gemini: str = "",
    openrouter: str = "or-test",
) -> Any:
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:test")
    monkeypatch.setenv("ALLOWED_USER_IDS", "1")
    monkeypatch.setenv("BOT_MODE", "polling")
    monkeypatch.setenv("NVIDIA_API_KEY", nvidia)
    monkeypatch.setenv("GROQ_API_KEY", groq)
    monkeypatch.setenv("GEMINI_API_KEY", gemini)
    monkeypatch.setenv("OPENROUTER_API_KEY", openrouter)
    return load_config(load_env_file=False)


def _ok_body(content: str | None, tool_calls: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    msg: dict[str, Any] = {"role": "assistant", "content": content}
    if tool_calls is not None:
        msg["tool_calls"] = tool_calls
    return {"choices": [{"message": msg}]}


async def test_router_fallback_on_413_429_and_empty_think(monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = _make_config(monkeypatch)
    seen: list[tuple[str, dict[str, Any]]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        seen.append((req.url.host, body))
        if req.url.host == "integrate.api.nvidia.com" and body["model"] == "qwen/qwen4-35b-a3b":
            return httpx.Response(429, headers={"Retry-After": "10"})
        if req.url.host == "api.groq.com":
            return httpx.Response(413, json={"error": "TPM limit"})
        if req.url.host == "integrate.api.nvidia.com":
            return httpx.Response(200, json=_ok_body("<think>plan</think>\n"))
        return httpx.Response(200, json=_ok_body("<think>hidden</think>Готово!"))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        router: LLMRouter = OpenAICompatRouter(cfg, client=client)
        res = await router.chat([{"role": "user", "content": "Привет"}])
    assert res.provider == "openrouter"
    assert res.text == "Готово!"
    assert len(seen) == 4


async def test_router_retries_short_429_and_strips_400_optional_params(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cfg = _make_config(monkeypatch, nvidia="nv-key", groq="", openrouter="")
    calls: list[dict[str, Any]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        calls.append(body)
        if len(calls) == 1:
            return httpx.Response(429, headers={"Retry-After": "0.01"})
        if len(calls) == 2:
            assert body["chat_template_kwargs"] == {"enable_thinking": False}
            return httpx.Response(400, text="function calling unsupported")
        assert "chat_template_kwargs" not in body
        assert "tools" not in body
        return httpx.Response(200, json=_ok_body("Ок без tools"))

    tools = [{"type": "function", "function": {"name": "web_search", "parameters": {}}}]
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        router = OpenAICompatRouter(cfg, client=client)
        res = await router.chat(
            [{"role": "user", "content": "тест"}], tools=tools, disable_thinking=True
        )
    assert res.text == "Ок без tools"
    assert len(calls) == 3


async def test_router_handles_remote_protocol_error_invalid_json_and_bad_choices(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cfg = _make_config(monkeypatch, nvidia="nv-secret", groq="gr-secret", openrouter="or-secret")
    step = 0

    def handler(req: httpx.Request) -> httpx.Response:
        nonlocal step
        step += 1
        if step == 1:
            raise httpx.RemoteProtocolError("peer closed without sending complete message body")
        if step == 2:
            return httpx.Response(200, text="<html>bad gateway</html>")
        if step == 3:
            return httpx.Response(200, json={"choices": ["not-a-dict"]})
        return httpx.Response(200, json=_ok_body("Финальный фолбэк"))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        router = OpenAICompatRouter(cfg, client=client)
        res = await router.chat([{"role": "user", "content": "Привет"}])
    assert res.provider == "openrouter"
    assert res.text == "Финальный фолбэк"

    def always_proto_err(req: httpx.Request) -> httpx.Response:
        raise httpx.RemoteProtocolError("stream broken", request=req)

    async with httpx.AsyncClient(transport=httpx.MockTransport(always_proto_err)) as client:
        router_fail = OpenAICompatRouter(cfg, client=client)
        with pytest.raises(LLMUnavailableError) as exc_info:
            await router_fail.chat([{"role": "user", "content": "hi"}])
        assert "nv-secret" not in str(exc_info.value)
        with pytest.raises(LLMUnavailableError) as stt_exc:
            await router_fail.transcribe(b"ogg", "v.ogg", "audio/ogg")
        assert "gr-secret" not in str(stt_exc.value)
        assert stt_exc.value.__cause__ is None


async def test_router_skips_missing_keys_and_handles_groq_tools_dict_args(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cfg = _make_config(monkeypatch, nvidia="", groq="gr-only", openrouter="")
    captured: dict[str, Any] = {}

    def handler(req: httpx.Request) -> httpx.Response:
        captured.update(json.loads(req.content))
        call = {"id": "c1", "function": {"name": "web_search", "arguments": {"q": "a"}}}
        return httpx.Response(200, json=_ok_body(None, tool_calls=[call]))

    tools = [{"type": "function", "function": {"name": "web_search", "parameters": {}}}]
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        router = OpenAICompatRouter(cfg, client=client)
        res = await router.chat([{"role": "user", "content": "найди"}], tools=tools)

    assert res.provider == "groq"
    assert res.model == "qwen/qwen3.8-27b"
    assert captured["reasoning_format"] == "parsed"
    assert res.tool_calls[0].name == "web_search"
    assert json.loads(res.tool_calls[0].arguments_json) == {"q": "a"}


async def test_router_vision_route_never_falls_back_to_text_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cfg = _make_config(monkeypatch)
    models_called: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        models_called.append(body["model"])
        if body["model"] == "nvidia/nemotron-3.5-super-vl-120b-a12b":
            return httpx.Response(503)
        return httpx.Response(200, json=_ok_body("На фото кот"))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        router = OpenAICompatRouter(cfg, client=client)
        res = await router.chat(
            [{"role": "user", "content": None}],
            model_override="ultra",
            image_data_url="data:image/png;base64,AAAA",
        )
    assert res.text == "На фото кот"
    assert "nvidia/nemotron-3-ultra-550b-a55b" not in models_called
    assert models_called == ["nvidia/nemotron-3.5-super-vl-120b-a12b", "qwen/qwen3.8-27b"]


async def test_router_transcribe_and_missing_keys_error(monkeypatch: pytest.MonkeyPatch) -> None:
    cfg_empty = _make_config(monkeypatch, nvidia="", groq="", openrouter="")
    router_empty = OpenAICompatRouter(cfg_empty)
    try:
        with pytest.raises(LLMConfigurationError):
            await router_empty.chat([{"role": "user", "content": "hi"}])
        with pytest.raises(LLMConfigurationError):
            await router_empty.transcribe(b"ogg", "voice.ogg", "audio/ogg")
    finally:
        await router_empty.aclose()

    cfg_groq = _make_config(monkeypatch, nvidia="", groq="gr-key", openrouter="")

    def handler(req: httpx.Request) -> httpx.Response:
        assert req.url.path.endswith("/audio/transcriptions")
        assert b"whisper-large-v3-turbo" in req.content
        return httpx.Response(200, json={"text": "Напомни завтра позвонить"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        router = OpenAICompatRouter(cfg_groq, client=client)
        transcript = await router.transcribe(b"oggdata", "v.ogg", "audio/ogg")
        assert transcript == "Напомни завтра позвонить"


async def test_memory_service_crud_caps_and_gemma_learning_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cfg = _make_config(monkeypatch, nvidia="", groq="", openrouter="or-only")
    db = SQLiteStorage(":memory:")
    await db.init()
    try:
        mock_200 = httpx.MockTransport(lambda _: httpx.Response(200))
        async with httpx.AsyncClient(transport=mock_200) as c:
            svc_or_only = MemoryService(db, OpenAICompatRouter(cfg, client=c), cfg)
            await svc_or_only.learn_from_turn(1, "Меня зовут Алексей", "Приятно познакомиться!")
        assert await db.list_memories(1) == []

        cfg_groq = _make_config(monkeypatch, nvidia="", groq="gr-key", openrouter="or-key")
        old_id = await db.add_memory(1, "fact", "Живёт в Казани")
        for idx in range(55):
            await db.add_memory(1, "knowledge", f"Факт {idx}")
        seen_body: dict[str, Any] = {}

        def handler(req: httpx.Request) -> httpx.Response:
            seen_body.update(json.loads(req.content))
            payload = {
                "add": [{"category": "fact", "content": "Живёт в Москве"}],
                "delete_ids": [old_id],
            }
            return httpx.Response(
                200, json=_ok_body(f"<think>ok</think>```json\n{json.dumps(payload)}\n```")
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
            svc = MemoryService(db, OpenAICompatRouter(cfg_groq, client=c), cfg_groq)
            long_id = await svc.remember(1, "rule", "x" * 600)
            assert any(len(m.content) == 500 for m in await svc.list_memories(1))
            assert await svc.forget(1, long_id) is True

            await svc.learn_from_turn(1, "Привет!", "Привет!")
            assert seen_body == {}
            await svc.learn_from_turn(
                1, "Я переехал жить в Москву", "Отлично!", model_override="gemma"
            )

        assert seen_body["reasoning_effort"] == "none"
        mems = await svc.list_memories(1)
        prompt = svc.build_system_prompt(mems, "Europe/Moscow", "2026-12-15T22:00:00+03:00")
        assert "Живёт в Москве" in prompt
        assert "Факт 0" not in prompt  # capped to last 50 memories
        assert await svc.clear_memories(1) >= 1
    finally:
        await db.close()


def test_strip_thinking_and_unavailable_error() -> None:
    assert strip_thinking("<think>abc</think> Ответ <think>cut") == "Ответ"
    assert LLMUnavailableError("err") is not None


async def test_router_gemini_alias_fallback_and_vision(monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = _make_config(monkeypatch, nvidia="", groq="gr-test", gemini="gm-test", openrouter="")
    seen_hosts: list[tuple[str, str]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        seen_hosts.append((req.url.host, body["model"]))
        if req.url.host == "api.groq.com":
            return httpx.Response(413, text="too large")
        return httpx.Response(200, json=_ok_body("Ответ Gemini"))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        router = OpenAICompatRouter(cfg, client=c)
        text_resp = await router.chat([{"role": "user", "content": "Длинный запрос"}])
        vision_resp = await router.chat(
            [{"role": "user", "content": "Что тут?"}],
            image_data_url="data:image/png;base64,AAA=",
        )
        direct_resp = await router.chat(
            [{"role": "user", "content": "Привет"}],
            model_override="gemini",
        )

    assert text_resp.provider == "gemini"
    assert text_resp.model == "gemini-flash-latest"
    assert vision_resp.provider == "gemini"
    assert direct_resp.provider == "gemini"
    assert ("generativelanguage.googleapis.com", "gemini-flash-latest") in seen_hosts
