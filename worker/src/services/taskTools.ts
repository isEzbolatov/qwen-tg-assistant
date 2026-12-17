import { MODEL_ALIASES } from "../llm/providers";
import type { ToolDefinition } from "../llm/types";
import { VALID_TASK_PRIORITIES, validateCalendarDate, type Storage, type TaskPriority } from "../storage/models";
import { renderMermaidToPng, type DiagramAttachment } from "./diagrams";
import type { MemoryService } from "./memory";
import { getLocalParts } from "./scheduleParse";
import type { SchedulerService } from "./scheduler";
import type { SearchService } from "./search";
import type { readWebpage } from "./webpage";

export const MAX_DIAGRAMS_PER_TURN = 2;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad2 = (n: number): string => String(n).padStart(2, "0");

export interface ToolExecutionContext {
  readonly userId: number;
  readonly storage?: Storage;
  readonly search?: SearchService;
  readonly scheduler?: SchedulerService;
  readonly memory?: MemoryService;
  readonly setModel?: (model: string) => Promise<string>;
  readonly readWebpageFn?: typeof readWebpage;
  readonly renderDiagramFn?: typeof renderMermaidToPng;
  readonly collectedPhotos?: DiagramAttachment[];
  readonly onTasksTouched?: () => void;
  readonly deadlineMs?: number;
}

export function buildTaskAndPrefSchemas(hasScheduler: boolean): ToolDefinition[] {
  const fn = (name: string, description: string, parameters: Record<string, unknown>): ToolDefinition => ({
    type: "function",
    function: { name, description, parameters },
  });
  const list: ToolDefinition[] = [];
  if (hasScheduler) {
    list.push(
      fn("manage_tasks", "Задачи (YYYY-MM-DD, HH:MM).", {
        type: "object",
        properties: {
          action: { type: "string", enum: ["add", "complete", "list"] },
          title: { type: "string" },
          due_date: { type: "string" },
          due_time: { type: "string" },
          priority: { type: "string", enum: ["high", "normal", "low"] },
          task_id: { type: "integer", minimum: 1 },
          status: { type: "string", enum: ["todo", "done"] },
        },
        required: ["action"],
      }),
    );
  }
  list.push(
    fn("draw_diagram", "PNG-схема Mermaid (без лиц).", {
      type: "object",
      properties: { mermaid_code: { type: "string" }, caption: { type: "string" } },
      required: ["mermaid_code"],
    }),
    fn("update_preferences", "Сменить модель, пояс или чек-ины.", {
      type: "object",
      properties: {
        model: { type: "string", enum: [...MODEL_ALIASES] },
        timezone: { type: "string" },
        checkins_enabled: { type: "boolean" },
        morning_time: { type: "string" },
        midday_time: { type: "string" },
        evening_time: { type: "string" },
      },
    }),
  );
  return list;
}

async function resolveDefaultDueDate(ctx: ToolExecutionContext): Promise<string> {
  const tz = ctx.scheduler ? await ctx.scheduler.getTimezone(ctx.userId) : "Europe/Moscow";
  const local = getLocalParts(new Date(), tz);
  return `${local.year}-${pad2(local.month)}-${pad2(local.day)}`;
}

export async function handleManageTasks(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<string> {
  if (!ctx.storage) return "Хранилище задач недоступно.";
  const action = typeof args.action === "string" ? args.action.trim() : "";

  if (action === "add") {
    const title = typeof args.title === "string" ? args.title.trim() : "";
    if (!title) return "Ошибка manage_tasks: для add нужен параметр title.";
    const rawDate = typeof args.due_date === "string" ? args.due_date.trim() : "";
    if (rawDate) {
      const m = DATE_RE.exec(rawDate);
      if (!m || !validateCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
        return "Ошибка manage_tasks: некорректный due_date (ожидается YYYY-MM-DD).";
      }
    }
    const dueTime = typeof args.due_time === "string" ? args.due_time.trim() : "";
    const dueDate = rawDate || (dueTime ? await resolveDefaultDueDate(ctx) : undefined);
    const rawPrio = typeof args.priority === "string" ? args.priority.trim() : "normal";
    const priority: TaskPriority = VALID_TASK_PRIORITIES.has(rawPrio) ? (rawPrio as TaskPriority) : "normal";
    const id = await ctx.storage.addTask(ctx.userId, title, {
      dueDate: dueDate || null,
      dueTime: dueTime || null,
      priority,
    });
    ctx.onTasksTouched?.();
    const when = [dueDate, dueTime].filter(Boolean).join(" ");
    return `Задача #${id} добавлена: ${title}${when ? ` (${when})` : ""}.`;
  }

  if (action === "complete") {
    const id = args.task_id;
    if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
      return "Ошибка manage_tasks: для complete нужен положительный целый task_id.";
    }
    const todayDate = await resolveDefaultDueDate(ctx);
    const done = await ctx.storage.completeTask(ctx.userId, id, todayDate);
    if (done) ctx.onTasksTouched?.();
    return done
      ? `Задача #${id} отмечена выполненной.`
      : `Активная задача #${id} не найдена.`;
  }

  if (action === "list") {
    const status = args.status === "done" ? "done" : "todo";
    const dueDate = typeof args.due_date === "string" && args.due_date.trim() ? args.due_date.trim() : undefined;
    const tasks = await ctx.storage.listTasks(ctx.userId, status, dueDate);
    if (tasks.length === 0) return status === "todo" ? "Активных задач пока нет." : "Выполненных задач пока нет.";
    return tasks
      .slice(0, 20)
      .map((t) => `[#${t.id}] [${t.priority}] ${t.title}${t.dueDate || t.dueTime ? ` (${[t.dueDate, t.dueTime].filter(Boolean).join(" ")})` : ""}`)
      .join("\n");
  }

  return "Ошибка manage_tasks: action должен быть add, complete или list.";
}

export async function handleDrawDiagram(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
  timeoutMs: number,
): Promise<string> {
  const code = typeof args.mermaid_code === "string" ? args.mermaid_code : "";
  if (!code.trim()) return "Ошибка draw_diagram: нужен параметр mermaid_code.";
  if (ctx.collectedPhotos && ctx.collectedPhotos.length >= MAX_DIAGRAMS_PER_TURN) {
    return `Лимит: не более ${MAX_DIAGRAMS_PER_TURN} схем за один ответ.`;
  }
  const render = ctx.renderDiagramFn ?? renderMermaidToPng;
  const pngBytes = await render(code, timeoutMs);
  const caption = typeof args.caption === "string" ? args.caption.trim().slice(0, 200) : "";
  ctx.collectedPhotos?.push({ pngBytes, caption });
  return "PNG-схема готова и будет отправлена пользователю в этом ответе.";
}

export async function handleUpdatePreferences(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<string> {
  const applied: string[] = [];
  if (typeof args.model === "string" && args.model.trim()) {
    const candidate = args.model.trim().toLowerCase();
    if (!(MODEL_ALIASES as readonly string[]).includes(candidate)) {
      return `Ошибка update_preferences: неизвестный алиас модели. Доступны: ${MODEL_ALIASES.join(", ")}.`;
    }
    if (!ctx.setModel) return "Переключение модели недоступно в этом контексте.";
    const active = await ctx.setModel(candidate);
    applied.push(`модель → ${active}`);
  }
  if (typeof args.timezone === "string" && args.timezone.trim()) {
    if (!ctx.scheduler) return "Настройка часового пояса отключена.";
    const tz = await ctx.scheduler.setTimezone(ctx.userId, args.timezone);
    applied.push(`пояс → ${tz}`);
  }
  const hasCheckinPatch =
    typeof args.checkins_enabled === "boolean" ||
    typeof args.morning_time === "string" ||
    typeof args.midday_time === "string" ||
    typeof args.evening_time === "string";
  if (hasCheckinPatch) {
    if (!ctx.scheduler) return "Настройка чек-инов отключена.";
    const next = await ctx.scheduler.setCheckinSettings(ctx.userId, {
      enabled: typeof args.checkins_enabled === "boolean" ? args.checkins_enabled : undefined,
      morning: typeof args.morning_time === "string" ? args.morning_time : undefined,
      midday: typeof args.midday_time === "string" ? args.midday_time : undefined,
      evening: typeof args.evening_time === "string" ? args.evening_time : undefined,
    });
    applied.push(`чек-ины → ${next.enabled ? `вкл (${next.morning}, ${next.midday}, ${next.evening})` : "выкл"}`);
  }
  return applied.length > 0
    ? `Настройки обновлены: ${applied.join("; ")}.`
    : "Не передано ни одного параметра для обновления.";
}
