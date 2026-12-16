import { buildExtractionPrompt, extractJsonObject } from "../llm/prompts";
import type { LLMRouter } from "../llm/types";
import {
  VALID_MEMORY_CATEGORIES,
  type MemoryCategory,
  type MemoryRecord,
  type Storage,
} from "../storage/models";

export const MAX_MEMORY_CONTENT_CHARS = 500;
export const MIN_LEARN_TEXT_CHARS = 12;
export const MIN_LEARN_REMAINING_MS = 4_000;
const MAX_EXTRACT_UPDATES = 5;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Manages long-term user memories and safe background turn extraction. */
export class MemoryService {
  constructor(
    private readonly storage: Storage,
    private readonly llm: LLMRouter,
  ) {}

  async remember(userId: number, category: MemoryCategory, content: string): Promise<number> {
    if (!VALID_MEMORY_CATEGORIES.has(category)) {
      throw new Error(`Unsupported memory category: ${category}`);
    }
    const normalized = content.trim().slice(0, MAX_MEMORY_CONTENT_CHARS).trim();
    if (!normalized) throw new Error("Текст заметки не может быть пустым.");
    return this.storage.addMemory(userId, category, normalized);
  }

  listMemories(userId: number): Promise<MemoryRecord[]> {
    return this.storage.listMemories(userId);
  }

  async forget(userId: number, memoryId: number): Promise<boolean> {
    if (!Number.isInteger(memoryId) || memoryId <= 0) return false;
    return this.storage.deleteMemory(userId, memoryId);
  }

  clearMemories(userId: number): Promise<number> {
    return this.storage.clearMemories(userId);
  }

  async learnFromTurn(
    userId: number,
    userText: string,
    assistantText: string,
    modelOverride?: string | null,
    deadlineMs?: number,
  ): Promise<void> {
    const trimmedUser = userText.trim();
    if (trimmedUser.length < MIN_LEARN_TEXT_CHARS) return;
    if (deadlineMs !== undefined && deadlineMs - Date.now() < MIN_LEARN_REMAINING_MS) return;

    try {
      const existing = await this.storage.listMemories(userId);
      const prompt = buildExtractionPrompt(trimmedUser, assistantText, existing);
      const response = await this.llm.chat({
        messages: [
          { role: "system", content: "Ты — строгий JSON-экстрактор памяти." },
          { role: "user", content: prompt },
        ],
        modelOverride: modelOverride ?? null,
        disableThinking: true,
        preferFast: true,
        allowOpenrouterFallback: false,
        deadlineMs,
      });

      const parsed: unknown = JSON.parse(extractJsonObject(response.text));
      if (!isPlainRecord(parsed)) return;

      if (Array.isArray(parsed.delete_ids)) {
        for (const id of parsed.delete_ids.slice(0, MAX_EXTRACT_UPDATES)) {
          if (typeof id === "number" && Number.isInteger(id) && id > 0) {
            await this.storage.deleteMemory(userId, id);
          }
        }
      }

      if (Array.isArray(parsed.add)) {
        for (const item of parsed.add.slice(0, MAX_EXTRACT_UPDATES)) {
          if (!isPlainRecord(item)) continue;
          const cat = item.category;
          const rawContent = item.content;
          if (typeof cat !== "string" || !VALID_MEMORY_CATEGORIES.has(cat)) continue;
          if (typeof rawContent !== "string") continue;
          const normalized = rawContent.trim().slice(0, MAX_MEMORY_CONTENT_CHARS).trim();
          if (!normalized) continue;
          await this.storage.addMemory(userId, cat as MemoryCategory, normalized);
        }
      }
    } catch (err) {
      console.warn(JSON.stringify({ event: "memory_learn_failed", detail: err instanceof Error ? err.name : "Error" }));
    }
  }
}
