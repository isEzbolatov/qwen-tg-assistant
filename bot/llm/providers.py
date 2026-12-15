"""Provider catalog, model aliases, and fallback chain resolution."""

from __future__ import annotations

from dataclasses import dataclass

from bot.config import Config
from bot.llm.types import LLMConfigurationError


@dataclass(frozen=True)
class ProviderEndpoint:
    """Configured OpenAI-compatible inference provider."""

    name: str
    base_url: str
    api_key: str


@dataclass(frozen=True)
class RouteTarget:
    """Concrete `(provider, model)` candidate in a fallback chain."""

    provider: str
    model: str
    base_url: str
    api_key: str


TEXT_ALIASES: dict[str, tuple[tuple[str, str], ...]] = {
    "qwen4": (
        ("nvidia", "qwen/qwen4-35b-a3b"),
        ("groq", "qwen/qwen3.8-27b"),
        ("nvidia", "nvidia/nemotron-3-ultra-550b-a55b"),
        ("gemini", "gemini-flash-latest"),
        ("openrouter", "openrouter/free"),
    ),
    "default": (
        ("nvidia", "qwen/qwen4-35b-a3b"),
        ("groq", "qwen/qwen3.8-27b"),
        ("nvidia", "nvidia/nemotron-3-ultra-550b-a55b"),
        ("gemini", "gemini-flash-latest"),
        ("openrouter", "openrouter/free"),
    ),
    "qwen3.8": (
        ("groq", "qwen/qwen3.8-27b"),
        ("nvidia", "qwen/qwen4-35b-a3b"),
        ("gemini", "gemini-flash-latest"),
        ("openrouter", "openrouter/free"),
    ),
    "gemini": (
        ("gemini", "gemini-flash-latest"),
        ("groq", "qwen/qwen3.8-27b"),
        ("openrouter", "openrouter/free"),
    ),
    "ultra": (
        ("nvidia", "nvidia/nemotron-3-ultra-550b-a55b"),
        ("openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"),
    ),
    "nemotron": (
        ("nvidia", "nvidia/nemotron-3-ultra-550b-a55b"),
        ("openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"),
    ),
    "gemma": (("openrouter", "google/gemma-4-31b-it:free"),),
}

VISION_CHAIN: tuple[tuple[str, str], ...] = (
    ("nvidia", "nvidia/nemotron-3.5-super-vl-120b-a12b"),
    ("groq", "qwen/qwen3.8-27b"),
    ("gemini", "gemini-flash-latest"),
    ("openrouter", "openrouter/free"),
)


def build_endpoints(config: Config) -> dict[str, ProviderEndpoint]:
    """Construct provider endpoints map from runtime configuration."""
    return {
        "nvidia": ProviderEndpoint(
            "nvidia", "https://integrate.api.nvidia.com/v1", config.nvidia_api_key
        ),
        "groq": ProviderEndpoint(
            "groq", "https://api.groq.com/openai/v1", config.groq_api_key
        ),
        "gemini": ProviderEndpoint(
            "gemini",
            "https://generativelanguage.googleapis.com/v1beta/openai",
            config.gemini_api_key,
        ),
        "openrouter": ProviderEndpoint(
            "openrouter", "https://openrouter.ai/api/v1", config.openrouter_api_key
        ),
    }


def _infer_custom_targets(raw: str) -> list[tuple[str, str]]:
    if ":" in raw:
        prefix, rest = raw.split(":", 1)
        if prefix.lower() in {"nvidia", "groq", "gemini", "openrouter"} and rest.strip():
            return [(prefix.lower(), rest.strip())]
    if raw.endswith(":free") or raw.startswith("openrouter/"):
        return [("openrouter", raw)]
    if raw.startswith("gemini"):
        return [("gemini", raw)]
    if raw.startswith("qwen/qwen3.8"):
        return [("groq", raw)]
    return [("nvidia", raw), ("openrouter", raw), ("groq", raw)]


def resolve_route(
    endpoints: dict[str, ProviderEndpoint],
    *,
    model_override: str | None,
    default_alias: str,
    is_vision: bool,
    allow_openrouter: bool,
) -> list[RouteTarget]:
    """Resolve an ordered, configured fallback chain for text or vision inference."""
    candidates: list[tuple[str, str]] = []
    raw = (model_override or "").strip()

    if is_vision:
        if raw and raw.lower() not in TEXT_ALIASES:
            candidates.extend(_infer_custom_targets(raw))
        candidates.extend(VISION_CHAIN)
    else:
        key = (raw or default_alias).lower()
        if key in TEXT_ALIASES:
            candidates.extend(TEXT_ALIASES[key])
        else:
            candidates.extend(_infer_custom_targets(raw or default_alias))
            candidates.extend(TEXT_ALIASES["qwen4"])

    seen: set[tuple[str, str]] = set()
    targets: list[RouteTarget] = []
    for provider, model in candidates:
        if (provider, model) in seen:
            continue
        seen.add((provider, model))
        if provider == "openrouter" and not allow_openrouter:
            continue
        ep = endpoints.get(provider)
        if ep is not None and ep.api_key:
            targets.append(RouteTarget(provider, model, ep.base_url, ep.api_key))

    if not targets:
        raise LLMConfigurationError(
            "Не настроены API-ключи бесплатных моделей "
            "(NVIDIA_API_KEY, GROQ_API_KEY, GEMINI_API_KEY или OPENROUTER_API_KEY)."
        )
    return targets
