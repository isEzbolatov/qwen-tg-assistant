import { Buffer } from "node:buffer";
import type { AppConfig } from "../config/env";
import { buildSystemPrompt, buildThinkInstruction } from "../llm/prompts";
import {
  LLMConfigurationError,
  LLMError,
  LLMUnavailableError,
  type ChatMessagePayload,
  type LLMResponse,
  type LLMRouter,
  type ToolDefinition,
} from "../llm/types";
import type { Storage } from "../storage/models";
import { DocumentParseError, extractDocumentText, type ToMarkdownRunner } from "./files";
import { MemoryService, MIN_LEARN_REMAINING_MS, MIN_LEARN_TEXT_CHARS } from "./memory";
import { formatLocalDateTime, resolveZone } from "./scheduleParse";
import type { SchedulerService } from "./scheduler";
import type { SearchService } from "./search";
import { buildToolsSchema, runToolLoop } from "./tools";
import { sanitizeUntrusted, type readWebpage } from "./webpage";

export interface AssistantResult {
  readonly reply: string;
  readonly backgroundTask?: Promise<void>;
}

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
}

const SETTING_MODEL = "model";
const SETTING_TIMEZONE = "timezone";
const MAX_MODEL_LEN = 120;
const MAX_USER_TEXT_LEN = 12_000;
const MAX_SEARCH_QUERY_LEN = 500;
const VOICE_EXT_BY_MIME = new Map<string, string>([
  ["audio/ogg", "voice.ogg"],
  ["audio/mpeg", "voice.mp3"],
  ["audio/mp4", "voice.m4a"],
  ["audio/wav", "voice.wav"],
  ["audio/webm", "voice.webm"],
]);
const EMPTY_REPLY_FALLBACK = "Не удалось сформировать ответ. Попробуй переформулировать запрос.";

interface InferenceOptions {
  readonly historyText?: string;
  readonly imageDataUrl?: string | null;
  readonly allowTools?: boolean;
  readonly deepThink?: boolean;
  readonly deadlineMs?: number;
}

/** Facade coordinating history, memories, tool loops, media, and background learning. */
export class AssistantService {
  constructor(private readonly deps: AssistantDeps) {}

  async getActiveModel(userId: number): Promise<string> {
    const saved = await this.deps.storage.getSetting(userId, SETTING_MODEL);
    return (saved ?? "").trim() || this.deps.config.defaultModel;
  }

  async setActiveModel(userId: number, modelName: string): Promise<string> {
    const cleaned = modelName.trim();
    if (!cleaned || cleaned.length > MAX_MODEL_LEN || /\s/.test(cleaned)) {
      throw new AssistantError("Модель должна быть без пробелов и длиной от 1 до 120 символов.");
    }
    const value = cleaned.toLowerCase() === "default" ? "" : cleaned;
    await this.deps.storage.setSetting(userId, SETTING_MODEL, value);
    return value || this.deps.config.defaultModel;
  }

  resetDialog(userId: number): Promise<number> {
    return this.deps.storage.clearMessages(userId);
  }

  private async buildMessages(
    userId: number,
    userPrompt: string,
    deepThink: boolean,
  ): Promise<ChatMessagePayload[]> {
    const [memories, savedTz, history] = await Promise.all([
      this.deps.memory.listMemories(userId),
      this.deps.storage.getSetting(userId, SETTING_TIMEZONE),
      this.deps.storage.getRecentMessages(userId, this.deps.config.maxHistoryMessages),
    ]);
    const tz = resolveZone(savedTz, this.deps.config.defaultTimezone);
    const nowLocal = formatLocalDateTime(new Date(), tz);
    let systemPrompt = buildSystemPrompt(memories, tz, nowLocal);
    if (deepThink) systemPrompt = `${systemPrompt}\n\n${buildThinkInstruction()}`;

    const messages: ChatMessagePayload[] = [{ role: "system", content: systemPrompt }];
    for (const msg of history) {
      if (msg.role === "user" || msg.role === "assistant") {
        messages.push({ role: msg.role, content: msg.content });
      }
    }
    messages.push({ role: "user", content: userPrompt });
    return messages;
  }

  private async callLlmSafe(
    messages: readonly ChatMessagePayload[],
    modelOverride: string | null,
    opts: {
      tools?: readonly ToolDefinition[];
      imageDataUrl?: string | null;
      preferFast?: boolean;
      deepThink?: boolean;
      deadlineMs?: number;
    },
  ): Promise<LLMResponse> {
    try {
      return await this.deps.router.chat({
        messages,
        modelOverride,
        tools: opts.tools,
        imageDataUrl: opts.imageDataUrl,
        preferFast: opts.preferFast,
        deepThink: opts.deepThink,
        disableThinking: opts.deepThink ? false : undefined,
        deadlineMs: opts.deadlineMs,
      });
    } catch (err) {
      if (err instanceof LLMConfigurationError) {
        throw new AssistantError("Не настроены API-ключи ИИ. Проверь конфигурацию.");
      }
      if (err instanceof LLMUnavailableError) {
        throw new AssistantError("Бесплатные модели перегружены. Попробуй позже или выбери другую через /model.");
      }
      if (err instanceof LLMError) {
        throw new AssistantError("Не удалось получить ответ от ИИ. Попробуй позже.");
      }
      throw new AssistantError("Не удалось обработать запрос. Попробуй позже.");
    }
  }

  private async generateAndPersist(
    userId: number,
    userPrompt: string,
    opts: InferenceOptions = {},
  ): Promise<AssistantResult> {
    const promptText = userPrompt.trim();
    const storedUserText = (opts.historyText ?? promptText).trim().slice(0, MAX_USER_TEXT_LEN);
    const savedModel = await this.deps.storage.getSetting(userId, SETTING_MODEL);
    const modelOverride = (savedModel ?? "").trim() || null;
    const workingMessages = await this.buildMessages(userId, promptText, opts.deepThink === true);
    const tools =
      opts.allowTools !== false && !opts.imageDataUrl
        ? buildToolsSchema({
            hasSearch: Boolean(this.deps.search),
            hasScheduler: Boolean(this.deps.scheduler),
            hasMemory: true,
          })
        : [];

    const resp =
      tools.length > 0
        ? await runToolLoop(
            workingMessages,
            tools,
            (msgs, loopTools, preferFast) =>
              this.callLlmSafe(msgs, modelOverride, {
                tools: loopTools,
                preferFast,
                deepThink: opts.deepThink,
                deadlineMs: opts.deadlineMs,
              }),
            {
              userId,
              search: this.deps.search,
              scheduler: this.deps.scheduler,
              memory: this.deps.memory,
              readWebpageFn: this.deps.readWebpageFn,
              deadlineMs: opts.deadlineMs,
            },
          )
        : await this.callLlmSafe(workingMessages, modelOverride, {
            imageDataUrl: opts.imageDataUrl,
            deepThink: opts.deepThink,
            deadlineMs: opts.deadlineMs,
          });

    const reply = resp.text.trim() || EMPTY_REPLY_FALLBACK;
    await this.deps.storage.addMessage(userId, "user", storedUserText);
    await this.deps.storage.addMessage(userId, "assistant", reply);

    const enoughTime =
      opts.deadlineMs === undefined || opts.deadlineMs - Date.now() >= MIN_LEARN_REMAINING_MS;
    const backgroundTask =
      this.deps.config.autoLearn && storedUserText.length >= MIN_LEARN_TEXT_CHARS && enoughTime
        ? this.deps.memory.learnFromTurn(userId, storedUserText, reply, modelOverride, opts.deadlineMs)
        : undefined;
    return backgroundTask ? { reply, backgroundTask } : { reply };
  }

  async replyText(userId: number, text: string, deadlineMs?: number): Promise<AssistantResult> {
    const cleaned = text.trim().slice(0, MAX_USER_TEXT_LEN).trim();
    if (!cleaned) throw new AssistantError("Пустое сообщение. Напиши текст запроса.");
    return this.generateAndPersist(userId, cleaned, { deadlineMs });
  }

  async replyThink(userId: number, text: string, deadlineMs?: number): Promise<AssistantResult> {
    const cleaned = text.trim().slice(0, MAX_USER_TEXT_LEN).trim();
    if (!cleaned) throw new AssistantError("Укажи задачу после команды: `/think <вопрос>`.");
    return this.generateAndPersist(userId, cleaned, { deepThink: true, deadlineMs });
  }

  async replyVoice(
    userId: number,
    audioBytes: Uint8Array,
    mimeType = "audio/ogg",
    deadlineMs?: number,
  ): Promise<AssistantResult> {
    const normalizedMime = mimeType.split(";")[0]?.trim().toLowerCase() || "audio/ogg";
    const filename = VOICE_EXT_BY_MIME.get(normalizedMime) ?? "voice.ogg";
    let transcript: string;
    try {
      transcript = await this.deps.router.transcribe(audioBytes, filename, normalizedMime, deadlineMs);
    } catch (err) {
      if (err instanceof LLMConfigurationError) {
        throw new VoiceUnavailableError("Распознавание голосовых недоступно: не настроен сервис STT.");
      }
      throw new VoiceUnavailableError("Не удалось распознать голосовое сообщение. Напиши текстом.");
    }
    const cleaned = transcript.trim().slice(0, MAX_USER_TEXT_LEN).trim();
    if (!cleaned) throw new VoiceUnavailableError("Не удалось разобрать речь в голосовом сообщении.");
    return this.generateAndPersist(userId, `[Голосовое сообщение] ${cleaned}`, { deadlineMs });
  }

  async replyPhoto(
    userId: number,
    imageBytes: Uint8Array,
    mimeType: string,
    caption = "",
    deadlineMs?: number,
  ): Promise<AssistantResult> {
    if (imageBytes.byteLength === 0) throw new AssistantError("Не удалось прочитать изображение.");
    const safeMime = mimeType.split(";")[0]?.trim() || "image/jpeg";
    const dataUrl = `data:${safeMime};base64,${Buffer.from(imageBytes).toString("base64")}`;
    const cleanedCaption = caption.trim().slice(0, MAX_USER_TEXT_LEN).trim();
    const prompt = cleanedCaption || "Опиши, что на изображении, и помоги разобраться с ним.";
    const historyText = cleanedCaption ? `[Фото] ${cleanedCaption}` : "[Фото]";
    return this.generateAndPersist(userId, prompt, { historyText, imageDataUrl: dataUrl, deadlineMs });
  }

  async replyDocument(
    userId: number,
    filename: string,
    mimeType: string | null | undefined,
    bytes: Uint8Array,
    caption = "",
    deadlineMs?: number,
  ): Promise<AssistantResult> {
    const pdfTimeoutMs =
      deadlineMs !== undefined ? Math.max(1_000, Math.min(15_000, deadlineMs - Date.now() - 4_000)) : 15_000;
    let extracted: string;
    try {
      extracted = await extractDocumentText(this.deps.ai, filename, mimeType, bytes, pdfTimeoutMs);
    } catch (err) {
      if (err instanceof DocumentParseError) throw new AssistantError(err.message);
      throw new AssistantError("Не удалось обработать присланный файл.");
    }
    const cleanedCaption = caption.trim().slice(0, MAX_USER_TEXT_LEN).trim();
    const rawBase = filename.trim().split(/[\\/]/).pop()?.replace(/[\x00-\x1f\x7f\r\n]+/g, " ").trim() ?? "";
    const safeLabel = sanitizeUntrusted(rawBase).slice(0, 80) || "файл";
    const historyText = cleanedCaption ? `[Файл: ${safeLabel}] ${cleanedCaption}` : `[Файл: ${safeLabel}]`;
    const prompt = cleanedCaption
      ? `${extracted}\n\nВопрос пользователя: ${cleanedCaption}`
      : `${extracted}\n\nПроанализируй этот файл и кратко изложи главное по сути.`;
    return this.generateAndPersist(userId, prompt, { historyText, deadlineMs });
  }

  async searchAndSummarize(userId: number, query: string, deadlineMs?: number): Promise<AssistantResult> {
    if (!this.deps.search) throw new AssistantError("Веб-поиск сейчас отключён.");
    const cleaned = query.trim().slice(0, MAX_SEARCH_QUERY_LEN).trim();
    if (!cleaned) throw new AssistantError("Укажи поисковый запрос: `/search <что найти>`.");
    const timeoutMs = deadlineMs !== undefined ? Math.max(1_500, Math.min(8_000, deadlineMs - Date.now() - 3_000)) : 8_000;
    const results = await this.deps.search.search(cleaned, 5, timeoutMs);
    if (results.length === 0) return { reply: "По этому запросу ничего не нашлось. Попробуй переформулировать." };
    const prompt = this.deps.search.buildSummaryPrompt(cleaned, results);
    return this.generateAndPersist(userId, prompt, {
      historyText: `/search ${cleaned}`,
      allowTools: false,
      deadlineMs,
    });
  }
}
