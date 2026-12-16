import type {
  ChatMessagePayload,
  LLMResponse,
  ToolCall,
  ToolDefinition,
} from "../llm/types";
import { VALID_MEMORY_CATEGORIES, type MemoryCategory } from "../storage/models";
import type { MemoryService } from "./memory";
import { formatLocalDateTime } from "./scheduleParse";
import type { SchedulerService } from "./scheduler";
import type { SearchService } from "./search";
import { readWebpage } from "./webpage";

export const MAX_TOOL_ITERATIONS = 4;
export const MAX_CALLS_PER_ITERATION = 3;
export const FAST_SWITCH_REMAINING_MS = 11_000;
export const FINAL_SYNTHESIS_REMAINING_MS = 5_500;
export const MAX_TOOL_RESULT_CHARS = 12_000;

export interface ToolExecutionContext {
  readonly userId: number;
  readonly search?: SearchService;
  readonly scheduler?: SchedulerService;
  readonly memory?: MemoryService;
  readonly readWebpageFn?: typeof readWebpage;
  readonly deadlineMs?: number;
}

export type ToolLoopCaller = (
  messages: readonly ChatMessagePayload[],
  tools: readonly ToolDefinition[] | undefined,
  preferFast: boolean,
) => Promise<LLMResponse>;

function fnTool(name: string, description: string, parameters: Record<string, unknown>): ToolDefinition {
  return { type: "function", function: { name, description, parameters } };
}

export function buildToolsSchema(opts: {
  hasSearch: boolean;
  hasScheduler: boolean;
  hasMemory: boolean;
}): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  if (opts.hasSearch) {
    tools.push(
      fnTool("web_search", "Поиск актуальной информации в интернете.", {
        type: "object",
        properties: {
          query: { type: "string", description: "Поисковый запрос." },
          max_results: { type: "integer", minimum: 1, maximum: 8 },
        },
        required: ["query"],
      }),
      fnTool("read_webpage", "Открыть веб-страницу по http/https URL и извлечь полный текст.", {
        type: "object",
        properties: { url: { type: "string", description: "Публичный http/https URL." } },
        required: ["url"],
      }),
    );
  }
  if (opts.hasScheduler) {
    tools.push(
      fnTool("create_reminder", "Создать напоминание в локальном часовом поясе пользователя.", {
        type: "object",
        properties: {
          when: { type: "string", description: "Когда: 'in 15m', '18:30', 'завтра 09:00', 'daily 09:00', '2026-12-20 14:00'." },
          text: { type: "string", description: "Текст напоминания." },
        },
        required: ["when", "text"],
      }),
    );
  }
  if (opts.hasMemory) {
    tools.push(
      fnTool("save_memory", "Сохранить важное правило, факт или знание в долговременную память.", {
        type: "object",
        properties: {
          category: { type: "string", enum: ["rule", "fact", "knowledge"] },
          content: { type: "string", description: "Краткое содержание (1 предложение)." },
        },
        required: ["category", "content"],
      }),
      fnTool("delete_memory", "Удалить устаревшую или ошибочную запись памяти по её [#id].", {
        type: "object",
        properties: { memory_id: { type: "integer", minimum: 1 } },
        required: ["memory_id"],
      }),
    );
  }
  return tools;
}

function parseArgsRecord(rawJson: string): Record<string, unknown> | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson || "{}");
  } catch {
    return "Ошибка аргументов: невалидный JSON.";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "Ошибка аргументов: ожидался JSON-объект.";
  }
  return parsed as Record<string, unknown>;
}

function computeToolTimeoutMs(deadlineMs: number | undefined): number {
  if (deadlineMs === undefined) return 7_000;
  return Math.max(1_500, Math.min(7_000, deadlineMs - Date.now() - 2_000));
}

function truncateToolOutput(raw: string, maxChars = MAX_TOOL_RESULT_CHARS): string {
  if (raw.length <= maxChars) return raw;
  const closeMatch = /\n\[\/UNTRUSTED_[A-Z0-9_]+\]\s*$/.exec(raw);
  const closing = closeMatch ? closeMatch[0].trimEnd() : "";
  const marker = "\n...[обрезано]";
  const bodyLimit = Math.max(0, maxChars - marker.length - closing.length);
  return `${raw.slice(0, bodyLimit)}${marker}${closing}`;
}

export async function executeToolCall(call: ToolCall, ctx: ToolExecutionContext): Promise<string> {
  const args = parseArgsRecord(call.argumentsJson);
  if (typeof args === "string") return args;
  const timeoutMs = computeToolTimeoutMs(ctx.deadlineMs);

  try {
    if (call.name === "web_search") {
      if (!ctx.search) return "Инструмент web_search отключён.";
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return "Ошибка web_search: параметр query обязателен.";
      const limit = typeof args.max_results === "number" && Number.isFinite(args.max_results) ? args.max_results : 5;
      const results = await ctx.search.search(query, limit, timeoutMs);
      return truncateToolOutput(ctx.search.formatResultsForPrompt(results));
    }

    if (call.name === "read_webpage") {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!url) return "Ошибка read_webpage: параметр url обязателен.";
      const reader = ctx.readWebpageFn ?? readWebpage;
      return truncateToolOutput(await reader(url, { timeoutMs }));
    }

    if (call.name === "create_reminder") {
      if (!ctx.scheduler) return "Инструмент create_reminder отключён.";
      const when = typeof args.when === "string" ? args.when.trim() : "";
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!when || !text) return "Ошибка create_reminder: нужны параметры when и text.";
      const rem = await ctx.scheduler.scheduleReminder(ctx.userId, when, text);
      const tz = await ctx.scheduler.getTimezone(ctx.userId);
      return `Напоминание #${rem.id} создано на ${formatLocalDateTime(rem.runAtUtc, tz)} (${tz}).`;
    }

    if (call.name === "save_memory") {
      if (!ctx.memory) return "Инструмент save_memory отключён.";
      const cat = typeof args.category === "string" ? args.category.trim() : "";
      const content = typeof args.content === "string" ? args.content.trim() : "";
      if (!VALID_MEMORY_CATEGORIES.has(cat) || !content) {
        return "Ошибка save_memory: укажи category (rule|fact|knowledge) и непустой content.";
      }
      const id = await ctx.memory.remember(ctx.userId, cat as MemoryCategory, content);
      return `Сохранено в память [#${id}] (${cat}).`;
    }

    if (call.name === "delete_memory") {
      if (!ctx.memory) return "Инструмент delete_memory отключён.";
      const id = args.memory_id;
      if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
        return "Ошибка delete_memory: нужен положительный целый memory_id.";
      }
      const deleted = await ctx.memory.forget(ctx.userId, id);
      return deleted ? `Запись [#${id}] удалена из памяти.` : `Запись [#${id}] не найдена.`;
    }

    return `Неизвестный инструмент: ${call.name}`;
  } catch (err) {
    console.warn(JSON.stringify({ event: "tool_exec_error", tool: call.name, detail: err instanceof Error ? err.name : "Error" }));
    const msg = err instanceof Error ? err.message : "";
    const isInternal = !(err instanceof Error) || err instanceof TypeError || /D1_|SQLITE_|TypeError|TimeoutError|AbortError|internal/i.test(msg);
    if (!msg || isInternal) return "Ошибка выполнения инструмента. Попробуй другой запрос или параметры.";
    return `Ошибка ${call.name}: ${msg.slice(0, 200)}`;
  }
}

export async function runToolLoop(
  initialMessages: readonly ChatMessagePayload[],
  tools: readonly ToolDefinition[],
  callLlm: ToolLoopCaller,
  ctx: ToolExecutionContext,
  maxIterations = MAX_TOOL_ITERATIONS,
): Promise<LLMResponse> {
  const working: ChatMessagePayload[] = [...initialMessages];
  const remaining = (): number =>
    ctx.deadlineMs !== undefined ? ctx.deadlineMs - Date.now() : Number.POSITIVE_INFINITY;

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const remMs = remaining();
    if (remMs < FINAL_SYNTHESIS_REMAINING_MS) break;
    const resp = await callLlm(working, tools, remMs < FAST_SWITCH_REMAINING_MS);
    if (resp.toolCalls.length === 0) return resp;

    working.push({
      role: "assistant",
      content: resp.text,
      tool_calls: resp.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function" as const,
        function: { name: tc.name, arguments: tc.argumentsJson },
      })),
    });

    for (let idx = 0; idx < resp.toolCalls.length; idx += 1) {
      const tc = resp.toolCalls[idx]!;
      let output: string;
      if (idx >= MAX_CALLS_PER_ITERATION) {
        output = `Пропущено: лимит ${MAX_CALLS_PER_ITERATION} инструментов за шаг. Сформулируй ответ по уже найденному.`;
      } else if (remaining() < FINAL_SYNTHESIS_REMAINING_MS) {
        output = "Время ответа почти истекло. Дай финальный ответ по уже собранным данным.";
      } else {
        output = await executeToolCall(tc, ctx);
      }
      working.push({ role: "tool", tool_call_id: tc.id, content: output });
    }
  }

  return callLlm(working, undefined, true);
}
