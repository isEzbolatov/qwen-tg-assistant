import { LLMConfigurationError, LLMError, LLMUnavailableError, type ChatMessagePayload, type LLMResponse, type LLMRouter, type TaskProfile, type ToolDefinition } from "../llm/types";
import type { AppConfig } from "../config/env";
import { buildSystemPrompt, buildThinkInstruction } from "../llm/prompts";
import type { Storage } from "../storage/models";
import type { renderMermaidToPng } from "./diagrams";
import { DocumentParseError, extractDocumentText, type ToMarkdownRunner } from "./files";
import type { MemoryService } from "./memory";
import { formatLocalDateTime, resolveZone } from "./scheduleParse";
import type { SchedulerService } from "./scheduler";
import type { SearchService } from "./search";
import { sanitizeUntrusted, type readWebpage } from "./webpage";

export class AssistantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class VoiceUnavailableError extends AssistantError {}

export interface AssistantDeps {
  readonly storage: Storage;
  readonly router: LLMRouter;
  readonly memory: MemoryService;
  readonly config: AppConfig;
  readonly search?: SearchService;
  readonly scheduler?: SchedulerService;
  readonly ai?: ToMarkdownRunner;
  readonly readWebpageFn?: typeof readWebpage;
  readonly renderDiagramFn?: typeof renderMermaidToPng;
}

const SETTING_TIMEZONE = "timezone";
const VOICE_PREFIX_RE = /^\[Голосовое сообщение\]\s*/;
const VOICE_EXT_BY_MIME = new Map<string, string>([
  ["audio/ogg", "voice.ogg"],
  ["audio/mpeg", "voice.mp3"],
  ["audio/mp4", "voice.m4a"],
  ["audio/wav", "voice.wav"],
  ["audio/webm", "voice.webm"],
  ["video/mp4", "video_note.mp4"],
]);

export function stripVoicePrefix(raw: string): string {
  return raw.replace(VOICE_PREFIX_RE, "").trim();
}

export function extractUntrustedBody(extracted: string): string {
  const start = extracted.indexOf("[UNTRUSTED_FILE_CONTENT");
  if (start === -1) return extracted;
  const openEnd = extracted.indexOf("]\n", start);
  const close = extracted.lastIndexOf("\n[/UNTRUSTED_FILE_CONTENT]");
  return openEnd !== -1 && close > openEnd ? extracted.slice(openEnd + 2, close) : extracted;
}

export async function transcribeVoiceSafe(
  router: LLMRouter,
  audioBytes: Uint8Array,
  mimeType: string,
  deadlineMs?: number,
): Promise<string> {
  const normalizedMime = mimeType.split(";")[0]?.trim().toLowerCase() || "audio/ogg";
  const filename = VOICE_EXT_BY_MIME.get(normalizedMime) ?? "voice.ogg";
  let transcript: string;
  try {
    transcript = await router.transcribe(audioBytes, filename, normalizedMime, deadlineMs);
  } catch (err) {
    if (err instanceof LLMConfigurationError) {
      throw new VoiceUnavailableError("Распознавание голосовых недоступно: не настроен сервис STT.");
    }
    throw new VoiceUnavailableError("Не удалось распознать голосовое сообщение. Напиши текстом.");
  }
  const cleaned = transcript.trim();
  if (!cleaned) throw new VoiceUnavailableError("Не удалось разобрать речь в голосовом сообщении.");
  return cleaned;
}

export async function buildDocumentRequest(
  ai: ToMarkdownRunner | undefined,
  filename: string,
  mimeType: string | null | undefined,
  bytes: Uint8Array,
  cleanedCaption: string,
  deadlineMs?: number,
): Promise<{ prompt: string; historyText: string; classifyText: string }> {
  const docTimeoutMs =
    deadlineMs !== undefined ? Math.max(1_000, Math.min(15_000, deadlineMs - Date.now() - 4_000)) : 15_000;
  let extracted: string;
  try {
    extracted = await extractDocumentText(ai, filename, mimeType, bytes, docTimeoutMs);
  } catch (err) {
    if (err instanceof DocumentParseError) throw new AssistantError(err.message);
    throw new AssistantError("Не удалось обработать присланный файл.");
  }
  const rawBase = filename.trim().split(/[\\/]/).pop()?.replace(/[\x00-\x1f\x7f\r\n]+/g, " ").trim() ?? "";
  const safeLabel = sanitizeUntrusted(rawBase).slice(0, 80) || "файл";
  const historyText = cleanedCaption ? `[Файл: ${safeLabel}] ${cleanedCaption}` : `[Файл: ${safeLabel}]`;
  const bodyForClassify = extractUntrustedBody(extracted);
  return {
    historyText,
    classifyText: cleanedCaption ? `${cleanedCaption}\n${bodyForClassify}` : bodyForClassify,
    prompt: cleanedCaption
      ? `${extracted}\n\nВопрос пользователя: ${cleanedCaption}`
      : `${extracted}\n\nПроанализируй этот файл и кратко изложи главное по сути.`,
  };
}

export async function buildAssistantMessages(
  deps: AssistantDeps,
  userId: number,
  userPrompt: string,
  retrievalSeed: string,
  deepThink: boolean,
): Promise<{ messages: ChatMessagePayload[]; previousAssistantText?: string }> {
  const cleanedSeed = stripVoicePrefix(retrievalSeed);
  const [memories, retrieved, todoTasks, savedTz, history] = await Promise.all([
    deps.memory.listMemories(userId),
    cleanedSeed.length >= 4 ? deps.memory.searchMemories(userId, cleanedSeed, 8) : Promise.resolve([]),
    deps.storage.listTasks(userId, "todo"),
    deps.storage.getSetting(userId, SETTING_TIMEZONE),
    deps.storage.getRecentMessages(userId, deps.config.maxHistoryMessages),
  ]);
  const tz = resolveZone(savedTz, deps.config.defaultTimezone);
  let systemPrompt = buildSystemPrompt(memories, tz, formatLocalDateTime(new Date(), tz), retrieved, todoTasks);
  if (deepThink) systemPrompt = `${systemPrompt}\n\n${buildThinkInstruction()}`;

  const messages: ChatMessagePayload[] = [{ role: "system", content: systemPrompt }];
  let previousAssistantText: string | undefined;
  for (const msg of history) {
    if (msg.role === "user" || msg.role === "assistant") {
      messages.push({ role: msg.role, content: msg.content });
      if (msg.role === "assistant") previousAssistantText = msg.content;
    }
  }
  messages.push({ role: "user", content: userPrompt });
  return { messages, previousAssistantText };
}

export async function callLlmSafe(
  router: LLMRouter,
  messages: readonly ChatMessagePayload[],
  modelOverride: string | null,
  opts: {
    tools?: readonly ToolDefinition[];
    imageDataUrl?: string | null;
    preferFast?: boolean;
    taskProfile?: TaskProfile;
    deepThink?: boolean;
    deadlineMs?: number;
  },
): Promise<LLMResponse> {
  try {
    return await router.chat({
      messages,
      modelOverride,
      tools: opts.tools,
      imageDataUrl: opts.imageDataUrl,
      preferFast: opts.preferFast,
      taskProfile: opts.taskProfile,
      deepThink: opts.deepThink,
      disableThinking: opts.deepThink ? false : undefined,
      deadlineMs: opts.deadlineMs,
    });
  } catch (err) {
    if (err instanceof LLMConfigurationError) {
      throw new AssistantError("Не настроены API-ключи ИИ. Проверь конфигурацию.");
    }
    if (err instanceof LLMUnavailableError) {
      throw new AssistantError("Бесплатные модели сейчас перегружены. Попробуй чуть позже или попроси переключить модель.");
    }
    if (err instanceof LLMError) {
      throw new AssistantError("Не удалось получить ответ от ИИ. Попробуй позже.");
    }
    throw new AssistantError("Не удалось обработать запрос. Попробуй позже.");
  }
}
