import { buildConsolidationPrompt, buildExtractionPrompt, extractJsonObject } from "../llm/prompts";
import type { LLMRouter } from "../llm/types";
import {
  VALID_MEMORY_CATEGORIES,
  type ConsolidationRecord,
  type MemoryCategory,
  type MemoryRecord,
  type Storage,
} from "../storage/models";

export const MAX_MEMORY_CONTENT_CHARS = 500;
export const MIN_LEARN_TEXT_CHARS = 12;
export const MIN_LEARN_REMAINING_MS = 4_000;
export const MIN_CONSOLIDATION_MEMORIES = 6;
const MAX_EXTRACT_UPDATES = 5;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Manages long-term user memories, reflection extraction, FTS retrieval, and consolidation. */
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

  searchMemories(userId: number, query: string, limit = 8): Promise<MemoryRecord[]> {
    return this.storage.searchMemories(userId, query, limit);
  }

  getLatestConsolidation(userId: number): Promise<ConsolidationRecord | null> {
    return this.storage.getLatestConsolidation(userId);
  }

  async forget(userId: number, memoryId: number): Promise<boolean> {
    if (!Number.isInteger(memoryId) || memoryId <= 0) return false;
    return this.storage.deleteMemory(userId, memoryId);
  }

  clearMemories(userId: number): Promise<number> {
    return this.storage.clearMemories(userId);
  }

  private async applyParsedUpdates(
    userId: number,
    parsed: Record<string, unknown>,
    maxDeletes: number,
    maxAdds: number,
  ): Promise<{ deleted: number; added: number }> {
    let deleted = 0;
    let added = 0;
    if (Array.isArray(parsed.delete_ids)) {
      for (const id of parsed.delete_ids.slice(0, maxDeletes)) {
        if (typeof id === "number" && Number.isInteger(id) && id > 0) {
          if (await this.storage.deleteMemory(userId, id)) deleted += 1;
        }
      }
    }
    if (Array.isArray(parsed.add)) {
      for (const item of parsed.add.slice(0, maxAdds)) {
        if (!isPlainRecord(item)) continue;
        const cat = item.category;
        const rawContent = item.content;
        if (typeof cat !== "string" || !VALID_MEMORY_CATEGORIES.has(cat) || typeof rawContent !== "string") continue;
        const normalized = rawContent.trim().slice(0, MAX_MEMORY_CONTENT_CHARS).trim();
        if (!normalized) continue;
        await this.storage.addMemory(userId, cat as MemoryCategory, normalized);
        added += 1;
      }
    }
    return { deleted, added };
  }

  async learnFromTurn(
    userId: number,
    userText: string,
    assistantText: string,
    modelOverride?: string | null,
    deadlineMs?: number,
    previousAssistantText?: string,
  ): Promise<void> {
    const trimmedUser = userText.trim();
    if (trimmedUser.length < MIN_LEARN_TEXT_CHARS) return;
    if (deadlineMs !== undefined && deadlineMs - Date.now() < MIN_LEARN_REMAINING_MS) return;

    try {
      const existing = await this.storage.listMemories(userId);
      const prompt = buildExtractionPrompt(trimmedUser, assistantText, existing, previousAssistantText);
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
      await this.applyParsedUpdates(userId, parsed, MAX_EXTRACT_UPDATES, MAX_EXTRACT_UPDATES);
    } catch (err) {
      console.warn(JSON.stringify({ event: "memory_learn_failed", detail: err instanceof Error ? err.name : "Error" }));
    }
  }

  async consolidateForDate(
    userId: number,
    localDate: string,
    modelOverride?: string | null,
    deadlineMs?: number,
  ): Promise<boolean> {
    if (await this.storage.hasConsolidationForDate(userId, localDate)) return false;
    const existing = await this.storage.listMemories(userId);
    if (existing.length < MIN_CONSOLIDATION_MEMORIES) return false;

    try {
      const response = await this.llm.chat({
        messages: [
          { role: "system", content: "Ты — строгий JSON-редактор памяти." },
          { role: "user", content: buildConsolidationPrompt(existing) },
        ],
        modelOverride: modelOverride ?? null,
        disableThinking: true,
        preferFast: true,
        allowOpenrouterFallback: false,
        deadlineMs,
      });

      const parsed: unknown = JSON.parse(extractJsonObject(response.text));
      if (!isPlainRecord(parsed)) return false;
      const deleteIds = Array.isArray(parsed.delete_ids) ? parsed.delete_ids : [];
      const maxAllowedDeletes = Math.max(2, Math.floor(existing.length / 2));
      if (deleteIds.length > maxAllowedDeletes) {
        console.warn(JSON.stringify({ event: "consolidation_mass_delete_blocked", count: deleteIds.length }));
        return false;
      }

      const { deleted, added } = await this.applyParsedUpdates(userId, parsed, maxAllowedDeletes, maxAllowedDeletes);
      const summary = deleted > 0 || added > 0 ? `Сжатие памяти: -${deleted}, +${added}` : "Без дублей";
      await this.storage.saveConsolidation(userId, localDate, summary);
      return true;
    } catch (err) {
      console.warn(JSON.stringify({ event: "memory_consolidate_failed", detail: err instanceof Error ? err.name : "Error" }));
      return false;
    }
  }
}
