import { Buffer } from "node:buffer";
import { classifyTaskProfile } from "../llm/providers";
import type { ChatMessagePayload, ToolDefinition } from "../llm/types";
import {
  AssistantError,
  VoiceUnavailableError,
  buildAssistantMessages,
  buildDocumentRequest,
  callLlmSafe,
  stripVoicePrefix,
  transcribeVoiceSafe,
  type AssistantDeps,
} from "./assistantHelpers";
import type { DiagramAttachment } from "./diagrams";
import { MIN_LEARN_REMAINING_MS, MIN_LEARN_TEXT_CHARS } from "./memory";
import { buildToolsSchema, runToolLoop } from "./tools";

export { AssistantError, VoiceUnavailableError, type AssistantDeps };

export interface AssistantResult {
  readonly reply: string;
  readonly photos?: readonly DiagramAttachment[];
  readonly tasksTouched?: boolean;
  readonly backgroundTask?: Promise<void>;
}

const SETTING_MODEL = "model";
const MAX_MODEL_LEN = 120;
const MAX_USER_TEXT_LEN = 12_000;
const MAX_SEARCH_QUERY_LEN = 500;
const EMPTY_REPLY_FALLBACK = "Не удалось сформировать ответ. Попробуй переформулировать запрос.";

interface InferenceOptions {
  readonly historyText?: string;
  readonly classifyText?: string;
  readonly imageDataUrl?: string | null;
  readonly allowTools?: boolean;
  readonly deepThink?: boolean;
  readonly deadlineMs?: number;
}

/** Facade coordinating history, FTS5 retrieval, auto-routing, tool loops, diagrams, and learning. */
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

  private async generateAndPersist(
    userId: number,
    userPrompt: string,
    opts: InferenceOptions = {},
  ): Promise<AssistantResult> {
    const promptText = userPrompt.trim();
    const storedUserText = (opts.historyText ?? promptText).trim().slice(0, MAX_USER_TEXT_LEN);
    const savedModel = await this.deps.storage.getSetting(userId, SETTING_MODEL);
    const modelOverride = (savedModel ?? "").trim() || null;

    const retrievalSeed = (opts.historyText ?? promptText).trim();
    const { messages: workingMessages, previousAssistantText } = await buildAssistantMessages(
      this.deps,
      userId,
      promptText,
      retrievalSeed,
      opts.deepThink === true,
    );

    const classifySeed = stripVoicePrefix(opts.classifyText ?? promptText);
    const taskProfile = opts.imageDataUrl ? undefined : classifyTaskProfile(classifySeed, opts.deepThink);
    const tools =
      opts.allowTools !== false && !opts.imageDataUrl
        ? buildToolsSchema({
            hasSearch: Boolean(this.deps.search),
            hasScheduler: Boolean(this.deps.scheduler),
            hasMemory: true,
          })
        : [];
    const collectedPhotos: DiagramAttachment[] = [];
    let tasksTouched = false;
    const callLoop = (msgs: readonly ChatMessagePayload[], loopTools: readonly ToolDefinition[] | undefined, preferFast: boolean) =>
      callLlmSafe(this.deps.router, msgs, modelOverride, {
        tools: loopTools, preferFast, taskProfile, deepThink: opts.deepThink, deadlineMs: opts.deadlineMs,
      });

    const resp = tools.length > 0
      ? await runToolLoop(workingMessages, tools, callLoop, {
          userId,
          storage: this.deps.storage,
          search: this.deps.search,
          scheduler: this.deps.scheduler,
          memory: this.deps.memory,
          setModel: (m) => this.setActiveModel(userId, m),
          readWebpageFn: this.deps.readWebpageFn,
          renderDiagramFn: this.deps.renderDiagramFn,
          collectedPhotos,
          onTasksTouched: () => {
            tasksTouched = true;
          },
          deadlineMs: opts.deadlineMs,
        })
      : await callLlmSafe(this.deps.router, workingMessages, modelOverride, {
          imageDataUrl: opts.imageDataUrl, taskProfile, deepThink: opts.deepThink, deadlineMs: opts.deadlineMs,
        });

    const reply = resp.text.trim() || EMPTY_REPLY_FALLBACK;
    await this.deps.storage.addMessage(userId, "user", storedUserText);
    await this.deps.storage.addMessage(userId, "assistant", reply);

    const enoughTime =
      opts.deadlineMs === undefined || opts.deadlineMs - Date.now() >= MIN_LEARN_REMAINING_MS;
    const backgroundTask =
      this.deps.config.autoLearn && storedUserText.length >= MIN_LEARN_TEXT_CHARS && enoughTime
        ? this.deps.memory.learnFromTurn(userId, storedUserText, reply, modelOverride, opts.deadlineMs, previousAssistantText)
        : undefined;

    return {
      reply,
      ...(collectedPhotos.length > 0 ? { photos: collectedPhotos } : {}),
      ...(tasksTouched ? { tasksTouched: true } : {}),
      ...(backgroundTask ? { backgroundTask } : {}),
    };
  }

  async replyText(userId: number, text: string, deadlineMs?: number): Promise<AssistantResult> {
    const cleaned = text.trim().slice(0, MAX_USER_TEXT_LEN).trim();
    if (!cleaned) throw new AssistantError("Пустое сообщение. Напиши текст запроса.");
    return this.generateAndPersist(userId, cleaned, { deadlineMs });
  }

  async replyThink(userId: number, text: string, deadlineMs?: number): Promise<AssistantResult> {
    const cleaned = text.trim().slice(0, MAX_USER_TEXT_LEN).trim();
    if (!cleaned) throw new AssistantError("Укажи вопрос для глубокого разбора.");
    return this.generateAndPersist(userId, cleaned, { deepThink: true, deadlineMs });
  }

  async replyVoice(
    userId: number,
    audioBytes: Uint8Array,
    mimeType = "audio/ogg",
    deadlineMs?: number,
  ): Promise<AssistantResult> {
    const cleaned = (await transcribeVoiceSafe(this.deps.router, audioBytes, mimeType, deadlineMs))
      .slice(0, MAX_USER_TEXT_LEN)
      .trim();
    if (!cleaned) throw new VoiceUnavailableError("Не удалось разобрать речь в голосовом сообщении.");
    return this.generateAndPersist(userId, `[Голосовое сообщение] ${cleaned}`, { classifyText: cleaned, deadlineMs });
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
    const req = await buildDocumentRequest(
      this.deps.ai,
      filename,
      mimeType,
      bytes,
      caption.trim().slice(0, MAX_USER_TEXT_LEN).trim(),
      deadlineMs,
    );
    return this.generateAndPersist(userId, req.prompt, {
      historyText: req.historyText,
      classifyText: req.classifyText,
      deadlineMs,
    });
  }

  async planDay(userId: number, focus = "", deadlineMs?: number): Promise<AssistantResult> {
    const extra = focus.trim() ? ` Пожелания пользователя: ${focus.trim().slice(0, 500)}.` : "";
    const res = await this.generateAndPersist(
      userId,
      "Составь красивый и реалистичный план на сегодня по блокам Утро / День / Вечер с приоритетами " +
        "на основе активных задач и предпочтений." +
        extra,
      { historyText: focus.trim() ? `План дня: ${focus.trim()}` : "План дня", deadlineMs },
    );
    return { ...res, tasksTouched: true };
  }

  async createDiagram(userId: number, topic: string, deadlineMs?: number): Promise<AssistantResult> {
    const cleaned = topic.trim().slice(0, MAX_USER_TEXT_LEN).trim();
    if (!cleaned) throw new AssistantError("Опиши, какую схему или диаграмму нужно нарисовать.");
    return this.generateAndPersist(
      userId,
      `Нарисуй наглядную Mermaid-схему и отправь её картинкой через draw_diagram (строго без лиц и людей) по теме: ${cleaned}`,
      { historyText: `Схема: ${cleaned}`, classifyText: `схема ${cleaned}`, deadlineMs },
    );
  }

  async searchAndSummarize(userId: number, query: string, deadlineMs?: number): Promise<AssistantResult> {
    if (!this.deps.search) throw new AssistantError("Веб-поиск сейчас отключён.");
    const cleaned = query.trim().slice(0, MAX_SEARCH_QUERY_LEN).trim();
    if (!cleaned) throw new AssistantError("Укажи поисковый запрос.");
    const timeoutMs = deadlineMs !== undefined ? Math.max(1_500, Math.min(8_000, deadlineMs - Date.now() - 3_000)) : 8_000;
    const results = await this.deps.search.search(cleaned, 5, timeoutMs);
    if (results.length === 0) return { reply: "По этому запросу ничего не нашлось. Попробуй переформулировать." };
    return this.generateAndPersist(userId, this.deps.search.buildSummaryPrompt(cleaned, results), {
      historyText: `/search ${cleaned}`,
      allowTools: false,
      deadlineMs,
    });
  }
}
