import { MODEL_ALIASES } from "../llm/providers";
import { AssistantError } from "../services/assistant";
import type { MemoryCategory } from "../storage/models";
import { parsePositiveIntId, toSafeUserError } from "./formatting";
import {
  handleSchedulerCommand,
  type CommandDeps,
  type CommandResult,
  type ParsedCommand,
} from "./schedulerCommands";

export type { CommandDeps, CommandResult, ParsedCommand };

const COMMAND_RE = /^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i;
const MEMORY_PREFIXES: ReadonlyArray<readonly [string, MemoryCategory]> = [
  ["rule:", "rule"],
  ["правило:", "rule"],
  ["knowledge:", "knowledge"],
  ["знание:", "knowledge"],
  ["fact:", "fact"],
  ["факт:", "fact"],
];
const CATEGORY_LABELS: Readonly<Record<MemoryCategory, string>> = {
  rule: "правило",
  fact: "факт",
  knowledge: "знание",
};

const HELP_TEXT =
  "*Доступные команды:*\n" +
  "/think `<вопрос>` — глубокий пошаговый разбор сложной задачи\n" +
  "/remember `<текст>` — запомнить факт (`rule: ...`, `knowledge: ...`)\n" +
  "/memory — показать долговременную память\n" +
  "/forget `<id | all>` — удалить запись памяти или очистить всю\n" +
  "/reset — очистить историю диалога (память сохраняется)\n" +
  "/model `[алиас | default]` — посмотреть или сменить модель\n" +
  "/search `<запрос>` — поиск в интернете со сводкой\n" +
  "/remind `<когда> | <текст>` — напоминание (`15m`, `18:30`, `daily 09:00`)\n" +
  "/reminders — список активных напоминаний\n" +
  "/delremind `<id>` — удалить напоминание\n" +
  "/tz `[пояс]` — часовой пояс (`Europe/Moscow`, `UTC+3`)\n" +
  "/digest `[HH:MM | on | off]` — утренний дайджест\n\n" +
  "Можно писать обычным языком: просить запомнить/забыть факты, разбирать ссылки, " +
  "присылать голосовые (до 10 МБ), фото (до 5 МБ), PDF (до 4 МБ) и текстовые файлы (до 256 КБ).";

export function parseCommand(rawText: string): ParsedCommand | null {
  const match = COMMAND_RE.exec(rawText.trim());
  if (!match || !match[1]) return null;
  return { name: match[1].toLowerCase(), args: (match[2] ?? "").trim() };
}

function parseRememberArgs(raw: string): { category: MemoryCategory; content: string } {
  const cleaned = raw.trim();
  const lowered = cleaned.toLowerCase();
  for (const [prefix, category] of MEMORY_PREFIXES) {
    if (lowered.startsWith(prefix)) {
      return { category, content: cleaned.slice(prefix.length).trim() };
    }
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
      "Привет! Я твой умный личный ИИ-помощник на Cloudflare Workers.\n" +
        "Отвечаю кратко на бытовые вопросы и глубоко на сложные задачи, умею искать в сети, " +
        "читать ссылки, PDF/текстовые файлы, фото и голосовые, помнить факты и ставить напоминания.\n\n" +
        "Сложный разбор: /think <вопрос>\nВсе команды: /help",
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
    await deps.telegram.sendChatAction(chatId, "typing");
    try {
      const res = await deps.assistant.replyThink(userId, cmd.args, deadlineMs);
      await deps.telegram.sendMessageSafe(chatId, res.reply);
      return res.backgroundTask ? { handled: true, backgroundTask: res.backgroundTask } : { handled: true };
    } catch (err) {
      const msg = err instanceof AssistantError ? err.message : "Не удалось выполнить глубокий разбор.";
      await deps.telegram.sendMessageSafe(chatId, msg);
      return { handled: true };
    }
  }

  if (cmd.name === "remember") {
    if (!cmd.args) {
      await deps.telegram.sendMessageSafe(
        chatId,
        "Укажи, что запомнить: `/remember Я живу в Москве` или `/remember rule: Отвечай кратко`.",
      );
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

  if (cmd.name === "memory") {
    const items = await deps.memory.listMemories(userId);
    if (items.length === 0) {
      await deps.telegram.sendMessageSafe(
        chatId,
        "Долговременная память пока пуста. Добавь факт командой `/remember ...`.",
      );
      return { handled: true };
    }
    const lines = ["*Долговременная память:*"];
    for (const item of items) {
      lines.push(`\`#${item.id}\` [${CATEGORY_LABELS[item.category]}] ${item.content}`);
    }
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
    await deps.telegram.sendMessageSafe(
      chatId,
      deleted ? `Запись \`#${memId}\` удалена.` : `Запись \`#${memId}\` не найдена.`,
    );
    return { handled: true };
  }

  if (cmd.name === "reset") {
    const deleted = await deps.assistant.resetDialog(userId);
    await deps.telegram.sendMessageSafe(
      chatId,
      `История диалога очищена (удалено сообщений: ${deleted}). Память сохранена.`,
    );
    return { handled: true };
  }

  if (cmd.name === "model") {
    const aliases = MODEL_ALIASES.map((a) => `\`${a}\``).join(", ");
    if (!cmd.args) {
      const current = await deps.assistant.getActiveModel(userId);
      await deps.telegram.sendMessageSafe(
        chatId,
        `Текущая модель: \`${current}\`\nДоступные алиасы: ${aliases}\nСменить: \`/model ultra\` или \`/model default\`.`,
      );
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
