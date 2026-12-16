import { AssistantError, type AssistantService } from "../services/assistant";
import type { MemoryService } from "../services/memory";
import { formatLocalDateTime } from "../services/scheduleParse";
import type { SchedulerService } from "../services/scheduler";
import type { TelegramSender } from "./client";
import { parsePositiveIntId, toSafeUserError } from "./formatting";

export interface ParsedCommand {
  readonly name: string;
  readonly args: string;
}

export interface CommandResult {
  readonly handled: boolean;
  readonly backgroundTask?: Promise<void>;
}

export interface CommandDeps {
  readonly telegram: TelegramSender;
  readonly assistant: AssistantService;
  readonly memory: MemoryService;
  readonly scheduler: SchedulerService;
}

/** Handles `/search`, `/remind`, `/reminders`, `/delremind`, `/tz`, and `/digest`. */
export async function handleSchedulerCommand(
  cmd: ParsedCommand,
  chatId: number,
  userId: number,
  deps: CommandDeps,
  deadlineMs?: number,
): Promise<CommandResult> {
  if (cmd.name === "search") {
    const query = cmd.args.trim();
    if (!query) {
      await deps.telegram.sendMessageSafe(chatId, "Использование: `/search <поисковый запрос>`.");
      return { handled: true };
    }
    await deps.telegram.sendChatAction(chatId, "typing");
    try {
      const res = await deps.assistant.searchAndSummarize(userId, query, deadlineMs);
      await deps.telegram.sendMessageSafe(chatId, res.reply);
      return res.backgroundTask ? { handled: true, backgroundTask: res.backgroundTask } : { handled: true };
    } catch (err) {
      const msg = err instanceof AssistantError ? err.message : "Не удалось выполнить поиск.";
      await deps.telegram.sendMessageSafe(chatId, msg);
      return { handled: true };
    }
  }

  if (cmd.name === "remind") {
    try {
      const rem = await deps.scheduler.scheduleReminderFromCommand(userId, cmd.args);
      const tz = await deps.scheduler.getTimezone(userId);
      const localDt = formatLocalDateTime(rem.runAtUtc, tz);
      const suffix = rem.rruleInterval === "daily" ? " (ежедневно)" : "";
      await deps.telegram.sendMessageSafe(
        chatId,
        `Напоминание \`#${rem.id}\` на \`${localDt}\` (${tz})${suffix}: ${rem.text}`,
      );
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Не удалось создать напоминание."));
    }
    return { handled: true };
  }

  if (cmd.name === "reminders") {
    const items = await deps.scheduler.listReminders(userId);
    if (items.length === 0) {
      await deps.telegram.sendMessageSafe(
        chatId,
        "Активных напоминаний нет. Добавь через `/remind 15m | Проверить почту`.",
      );
      return { handled: true };
    }
    const tz = await deps.scheduler.getTimezone(userId);
    const lines = [`*Напоминания (${tz}):*`];
    for (const rem of items) {
      const badge = rem.rruleInterval === "daily" ? " [ежедневно]" : "";
      lines.push(`\`#${rem.id}\` ${formatLocalDateTime(rem.runAtUtc, tz)}${badge} — ${rem.text}`);
    }
    await deps.telegram.sendMessageSafe(chatId, lines.join("\n"));
    return { handled: true };
  }

  if (cmd.name === "delremind") {
    const remId = parsePositiveIntId(cmd.args);
    if (remId === null) {
      await deps.telegram.sendMessageSafe(chatId, "Использование: `/delremind <id>` (например `/delremind 2`).");
      return { handled: true };
    }
    const deleted = await deps.scheduler.deleteReminder(userId, remId);
    await deps.telegram.sendMessageSafe(
      chatId,
      deleted ? `Напоминание \`#${remId}\` удалено.` : `Напоминание \`#${remId}\` не найдено.`,
    );
    return { handled: true };
  }

  if (cmd.name === "tz") {
    const arg = cmd.args.trim();
    if (!arg) {
      const current = await deps.scheduler.getTimezone(userId);
      await deps.telegram.sendMessageSafe(
        chatId,
        `Текущий часовой пояс: \`${current}\`\nСменить: \`/tz Europe/Moscow\` или \`/tz UTC+3\`.`,
      );
      return { handled: true };
    }
    try {
      const updated = await deps.scheduler.setTimezone(userId, arg);
      await deps.telegram.sendMessageSafe(chatId, `Часовой пояс обновлён: \`${updated}\`.`);
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Неизвестный часовой пояс."));
    }
    return { handled: true };
  }

  if (cmd.name === "digest") {
    const arg = cmd.args.trim();
    if (!arg) {
      const s = await deps.scheduler.getDigestSettings(userId);
      const state = s.enabled ? "включён" : "выключен";
      await deps.telegram.sendMessageSafe(
        chatId,
        `Утренний дайджест: *${state}* в \`${s.timeHhmm}\`.\nИзменить: \`/digest 09:00\`, \`/digest on\` или \`/digest off\`.`,
      );
      return { handled: true };
    }
    try {
      const s = await deps.scheduler.setDigestSettings(userId, arg);
      const state = s.enabled ? "включён" : "выключен";
      await deps.telegram.sendMessageSafe(chatId, `Утренний дайджест: *${state}* (время \`${s.timeHhmm}\`).`);
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Неверный параметр для /digest."));
    }
    return { handled: true };
  }

  return { handled: false };
}
