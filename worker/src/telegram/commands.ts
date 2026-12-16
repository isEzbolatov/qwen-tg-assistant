import { MODEL_ALIASES } from "../llm/providers";
import type { MemoryCategory } from "../storage/models";
import { parsePositiveIntId, toSafeUserError } from "./formatting";
import {
  handleSchedulerCommand,
  runAssistantCommand,
  type CommandDeps,
  type CommandResult,
  type ParsedCommand,
} from "./schedulerCommands";

export type { CommandDeps, CommandResult, ParsedCommand };

const COMMAND_RE = /^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i;
const MEMORY_PREFIXES: ReadonlyArray<readonly [string, MemoryCategory]> = [
  ["rule:", "rule"],
  ["правило:", "rule"],
  ["lesson:", "lesson"],
  ["урок:", "lesson"],
  ["knowledge:", "knowledge"],
  ["знание:", "knowledge"],
  ["fact:", "fact"],
  ["факт:", "fact"],
];
const CATEGORY_LABELS: Readonly<Record<MemoryCategory, string>> = {
  rule: "правило",
  lesson: "урок",
  fact: "факт",
  knowledge: "знание",
};

const HELP_TEXT =
  "Просто пиши или наговаривай голосом — я сам выберу нейросеть, найду инфу, запомню правки, " +
  "поставлю задачи/напоминания, нарисую PNG-схему, разберу любые файлы/кружочки и сам напишу в 09:00, 14:00 и 21:00.\n\n" +
  "*Доступные команды:* (опциональные ярлыки)\n" +
  "/plan `[фокус]` — красивый план дня по задачам\n" +
  "/tasks `[текст]` и /done `<id>` — список, добавление и завершение задач\n" +
  "/diagram `<тема>` — нарисовать PNG-схему (Mermaid без лиц)\n" +
  "/lessons и /memory — выученные уроки, ревизии и память\n" +
  "/remember `<текст>` (`rule:`, `lesson:`, `knowledge:`), /forget `<id | all>`\n" +
  "/checkins `[on | off | 09:00 14:00 21:00]`, /remind, /reminders, /delremind, /tz, /digest\n" +
  "/think `<вопрос>`, /search `<запрос>`, /model `[алиас | default]`, /reset";

export function parseCommand(rawText: string): ParsedCommand | null {
  const match = COMMAND_RE.exec(rawText.trim());
  if (!match || !match[1]) return null;
  return { name: match[1].toLowerCase(), args: (match[2] ?? "").trim() };
}

function parseRememberArgs(raw: string): { category: MemoryCategory; content: string } {
  const cleaned = raw.trim();
  const lowered = cleaned.toLowerCase();
  for (const [prefix, category] of MEMORY_PREFIXES) {
    if (lowered.startsWith(prefix)) return { category, content: cleaned.slice(prefix.length).trim() };
  }
  return { category: "fact", content: cleaned };
}

/** Dispatches slash commands (`@botname` supported), returning whether handled and any background task. */
export async function dispatchCommand(
  chatId: number,
  userId: number,
  text: string,
  deps: CommandDeps,
  deadlineMs?: number,
): Promise<CommandResult> {
  const cmd = parseCommand(text);
  if (!cmd) return { handled: false };

  if (cmd.name === "start") {
    await deps.telegram.sendMessageSafe(
      chatId,
      "Привет! Я твой голосовой и текстовый ИИ-помощник.\n" +
        "Команды помнить не обязательно — просто скажи голосом или напиши, что сделать: " +
        "спланировать день, добавить задачу, поставить напоминание, нарисовать схему, разобрать файл (Word/Excel/PDF/код) или кружочек.\n\n" +
        "Список опциональных ярлыков: /help",
    );
    return { handled: true };
  }

  if (cmd.name === "help") {
    await deps.telegram.sendMessageSafe(chatId, HELP_TEXT);
    return { handled: true };
  }

  if (cmd.name === "think") {
    if (!cmd.args) {
      await deps.telegram.sendMessageSafe(chatId, "Использование: `/think <сложный вопрос или задача>`.");
      return { handled: true };
    }
    return runAssistantCommand(chatId, deps, () => deps.assistant.replyThink(userId, cmd.args, deadlineMs), "Не удалось выполнить глубокий разбор.");
  }

  if (cmd.name === "diagram") {
    if (!cmd.args) {
      await deps.telegram.sendMessageSafe(chatId, "Опиши тему схемы после `/diagram` или просто попроси об этом голосом.");
      return { handled: true };
    }
    return runAssistantCommand(chatId, deps, () => deps.assistant.createDiagram(userId, cmd.args, deadlineMs), "Не удалось нарисовать схему.");
  }

  if (cmd.name === "remember") {
    if (!cmd.args) {
      await deps.telegram.sendMessageSafe(chatId, "Укажи текст после `/remember` или просто скажи: «запомни...».");
      return { handled: true };
    }
    const { category, content } = parseRememberArgs(cmd.args);
    if (!content) {
      await deps.telegram.sendMessageSafe(chatId, "Текст после префикса не должен быть пустым.");
      return { handled: true };
    }
    try {
      const memId = await deps.memory.remember(userId, category, content);
      await deps.telegram.sendMessageSafe(chatId, `Запомнил (${CATEGORY_LABELS[category]}, #${memId}): ${content}`);
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Не удалось сохранить запись."));
    }
    return { handled: true };
  }

  if (cmd.name === "lessons") {
    const [items, latest] = await Promise.all([deps.memory.listMemories(userId), deps.memory.getLatestConsolidation(userId)]);
    const lessons = items.filter((m) => m.category === "lesson");
    if (lessons.length === 0 && !latest) {
      await deps.telegram.sendMessageSafe(chatId, "Уроков самообучения пока нет — я буду сам фиксировать их из твоих правок.");
      return { handled: true };
    }
    const lines = ["*Выученные уроки самообучения:*"];
    for (const l of lessons) lines.push(`\`#${l.id}\` ${l.content}`);
    if (latest) lines.push(`\nПоследняя ночная ревизия (${latest.localDate}): ${latest.summary}`);
    await deps.telegram.sendMessageSafe(chatId, lines.join("\n"));
    return { handled: true };
  }

  if (cmd.name === "memory") {
    const items = await deps.memory.listMemories(userId);
    if (items.length === 0) {
      await deps.telegram.sendMessageSafe(chatId, "Долговременная память пока пуста.");
      return { handled: true };
    }
    const lines = ["*Долговременная память:*"];
    for (const item of items) lines.push(`\`#${item.id}\` [${CATEGORY_LABELS[item.category]}] ${item.content}`);
    await deps.telegram.sendMessageSafe(chatId, lines.join("\n"));
    return { handled: true };
  }

  if (cmd.name === "forget") {
    if (!cmd.args) {
      await deps.telegram.sendMessageSafe(chatId, "Использование: `/forget <id>` или `/forget all`.");
      return { handled: true };
    }
    if (cmd.args.toLowerCase() === "all") {
      const removed = await deps.memory.clearMemories(userId);
      await deps.telegram.sendMessageSafe(chatId, `Очищено записей памяти: ${removed}.`);
      return { handled: true };
    }
    const memId = parsePositiveIntId(cmd.args);
    if (memId === null) {
      await deps.telegram.sendMessageSafe(chatId, "Укажи числовой ID (например `/forget 3`) или `/forget all`.");
      return { handled: true };
    }
    const deleted = await deps.memory.forget(userId, memId);
    await deps.telegram.sendMessageSafe(chatId, deleted ? `Запись \`#${memId}\` удалена.` : `Запись \`#${memId}\` не найдена.`);
    return { handled: true };
  }

  if (cmd.name === "reset") {
    const deleted = await deps.assistant.resetDialog(userId);
    await deps.telegram.sendMessageSafe(chatId, `История диалога очищена (удалено сообщений: ${deleted}). Память сохранена.`);
    return { handled: true };
  }

  if (cmd.name === "model") {
    const aliases = MODEL_ALIASES.map((a) => `\`${a}\``).join(", ");
    if (!cmd.args) {
      const current = await deps.assistant.getActiveModel(userId);
      await deps.telegram.sendMessageSafe(chatId, `Текущая модель: \`${current}\`\nДоступные алиасы: ${aliases}`);
      return { handled: true };
    }
    try {
      const chosen = await deps.assistant.setActiveModel(userId, cmd.args);
      await deps.telegram.sendMessageSafe(chatId, `Активная модель переключена на \`${chosen}\`.`);
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Некорректное имя модели."));
    }
    return { handled: true };
  }

  return handleSchedulerCommand(cmd, chatId, userId, deps, deadlineMs);
}
