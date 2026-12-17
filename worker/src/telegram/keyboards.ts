import type { TaskRecord, TodayTasksSnapshot } from "../storage/models";

export interface InlineKeyboardButton {
  readonly text: string;
  readonly callback_data?: string;
  readonly style?: "primary" | "success" | "danger";
  readonly web_app?: { readonly url: string };
}

export interface InlineKeyboardMarkup {
  readonly inline_keyboard: ReadonlyArray<readonly InlineKeyboardButton[]>;
}

export const PLAN_CARD_PREFIX = "📌 *План на сегодня*";
export const PLAN_CARD_PLAIN_PREFIX = "📌 План на сегодня";
const MAX_TASK_BTN_CHARS = 38;
const MAX_INLINE_TASKS = 6;

export function isPlanCardMessage(text: string | undefined): boolean {
  return Boolean(text && (text.startsWith(PLAN_CARD_PLAIN_PREFIX) || text.startsWith(PLAN_CARD_PREFIX)));
}

function truncateLabel(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

export function buildPlanProgressLine(tasks: readonly TaskRecord[]): string {
  if (tasks.length === 0) return "Задач на сегодня пока нет";
  const done = tasks.filter((t) => t.status === "done").length;
  const filled = Math.round((done / tasks.length) * 5);
  const bar = `${"▓".repeat(filled)}${"░".repeat(5 - filled)}`;
  return `${bar} ${done} из ${tasks.length} выполнено`;
}

/** Builds Bot API 9.4 colored inline task checkboxes + rollover + Mini App launch button. */
export function buildPlanCard(snapshot: TodayTasksSnapshot, appBaseUrl: string): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];

  for (const task of snapshot.tasks.slice(0, MAX_INLINE_TASKS)) {
    const isDone = task.status === "done";
    const timePrefix = task.dueTime ? `${task.dueTime} ` : "";
    const icon = isDone ? "✅" : "⬜";
    const text = truncateLabel(`${icon} ${timePrefix}${task.title}`, MAX_TASK_BTN_CHARS);
    rows.push([
      {
        text,
        callback_data: `t:tog:${task.id}`,
        ...(isDone ? { style: "success" as const } : {}),
      },
    ]);
  }

  if (snapshot.overdueCount > 0) {
    rows.push([{ text: `📅 Перенести со вчера (${snapshot.overdueCount})`, callback_data: "t:roll" }]);
  }

  const base = appBaseUrl.trim().replace(/\/+$/, "");
  if (base) {
    rows.push([
      { text: "📋 Открыть дашборд", web_app: { url: `${base}/app` }, style: "primary" },
      { text: "🔄", callback_data: "t:ref" },
    ]);
  } else {
    rows.push([{ text: "🔄 Обновить", callback_data: "t:ref" }]);
  }

  return { inline_keyboard: rows };
}

export function formatPlanMessageText(snapshot: TodayTasksSnapshot): string {
  const lines = [`${PLAN_CARD_PREFIX} (${snapshot.todayDate})`, buildPlanProgressLine(snapshot.tasks)];
  if (snapshot.tasks.length === 0) {
    lines.push("Просто скажи голосом или добавь в дашборде, что нужно сделать.");
  } else {
    lines.push("");
    for (const t of snapshot.tasks.slice(0, MAX_INLINE_TASKS)) {
      const icon = t.status === "done" ? "✅" : "⬜";
      const time = t.dueTime ? ` (${t.dueTime})` : "";
      lines.push(`${icon} ${t.title}${time}`);
    }
    if (snapshot.tasks.length > MAX_INLINE_TASKS) {
      lines.push(`\nВсего дел: ${snapshot.tasks.length} — остальные в дашборде.`);
    }
  }
  return lines.join("\n");
}
