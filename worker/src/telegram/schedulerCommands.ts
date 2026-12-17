import { AssistantError, type AssistantResult, type AssistantService } from "../services/assistant";
import type { MemoryService } from "../services/memory";
import { formatLocalDateTime } from "../services/scheduleParse";
import type { SchedulerService } from "../services/scheduler";
import type { Storage } from "../storage/models";
import type { TelegramSender } from "./client";
import { parsePositiveIntId, toSafeUserError } from "./formatting";
import { buildPlanCard, formatPlanMessageText, type InlineKeyboardMarkup } from "./keyboards";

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
  readonly storage?: Storage;
  readonly appBaseUrl?: string;
}

export async function buildPlanCardForUser(
  userId: number,
  deps: { readonly scheduler: SchedulerService; readonly storage?: Storage; readonly appBaseUrl?: string },
): Promise<InlineKeyboardMarkup | undefined> {
  if (!deps.storage) return undefined;
  const todayDate = await deps.scheduler.getTodayLocalDate(userId);
  const snapshot = await deps.storage.getTodayTasksSnapshot(userId, todayDate);
  return buildPlanCard(snapshot, deps.appBaseUrl ?? "");
}

export async function sendAssistantResult(
  telegram: TelegramSender,
  chatId: number,
  res: AssistantResult,
  replyMarkup?: InlineKeyboardMarkup,
): Promise<void> {
  await telegram.sendMessageSafe(chatId, res.reply, replyMarkup);
  for (const photo of res.photos ?? []) {
    await telegram.sendPhoto(chatId, photo.pngBytes, photo.caption);
  }
}

export async function runAssistantCommand(
  chatId: number,
  deps: CommandDeps,
  action: () => Promise<AssistantResult>,
  fallbackError: string,
  userId?: number,
): Promise<CommandResult> {
  await deps.telegram.sendChatAction(chatId, "typing");
  try {
    const res = await action();
    const markup =
      res.tasksTouched && userId !== undefined ? await buildPlanCardForUser(userId, deps) : undefined;
    await sendAssistantResult(deps.telegram, chatId, res, markup);
    return res.backgroundTask ? { handled: true, backgroundTask: res.backgroundTask } : { handled: true };
  } catch (err) {
    const msg = err instanceof AssistantError ? err.message : fallbackError;
    await deps.telegram.sendMessageSafe(chatId, msg);
    return { handled: true };
  }
}

/** Handles `/search`, `/plan`, `/tasks`, `/done`, `/checkins`, `/remind`, `/reminders`, `/delremind`, `/tz`, `/digest`. */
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
    return runAssistantCommand(chatId, deps, () => deps.assistant.searchAndSummarize(userId, query, deadlineMs), "Не удалось выполнить поиск.");
  }

  if (cmd.name === "plan") {
    return runAssistantCommand(chatId, deps, () => deps.assistant.planDay(userId, cmd.args, deadlineMs), "Не удалось составить план дня.", userId);
  }

  if (cmd.name === "tasks") {
    if (!cmd.args) {
      if (deps.storage) {
        const todayDate = await deps.scheduler.getTodayLocalDate(userId);
        const snapshot = await deps.storage.getTodayTasksSnapshot(userId, todayDate);
        await deps.telegram.sendMessageSafe(
          chatId,
          formatPlanMessageText(snapshot),
          buildPlanCard(snapshot, deps.appBaseUrl ?? ""),
        );
        return { handled: true };
      }
      const items = await deps.scheduler.listTasks(userId, "todo");
      if (items.length === 0) {
        await deps.telegram.sendMessageSafe(chatId, "Активных задач пока нет. Просто скажи голосом, что нужно сделать!");
        return { handled: true };
      }
      const lines = ["*Активные задачи:*"];
      for (const t of items) {
        const when = [t.dueDate, t.dueTime].filter(Boolean).join(" ");
        lines.push(`\`#${t.id}\` [${t.priority}] ${t.title}${when ? ` (${when})` : ""}`);
      }
      await deps.telegram.sendMessageSafe(chatId, lines.join("\n"));
      return { handled: true };
    }
    try {
      const todayDate = await deps.scheduler.getTodayLocalDate(userId);
      const id = await deps.scheduler.addTask(userId, cmd.args, { dueDate: todayDate });
      await deps.telegram.sendMessageSafe(chatId, `Задача \`#${id}\` добавлена: ${cmd.args}`);
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Не удалось добавить задачу."));
    }
    return { handled: true };
  }

  if (cmd.name === "done") {
    const taskId = parsePositiveIntId(cmd.args);
    if (taskId === null) {
      await deps.telegram.sendMessageSafe(chatId, "Укажи ID задачи (например `/done 3`).");
      return { handled: true };
    }
    const ok = await deps.scheduler.completeTask(userId, taskId);
    await deps.telegram.sendMessageSafe(chatId, ok ? `Задача \`#${taskId}\` выполнена!` : `Задача \`#${taskId}\` не найдена.`);
    return { handled: true };
  }

  if (cmd.name === "checkins") {
    if (!cmd.args) {
      const s = await deps.scheduler.getCheckinSettings(userId);
      const state = s.enabled ? "включены" : "выключены";
      await deps.telegram.sendMessageSafe(
        chatId,
        `Проактивные чек-ины: *${state}*\nУтро: \`${s.morning}\` | День: \`${s.midday}\` | Вечер: \`${s.evening}\``,
      );
      return { handled: true };
    }
    try {
      const parts = cmd.args.split(/\s+/).filter(Boolean);
      const lower = parts[0]?.toLowerCase();
      let patch: { enabled?: boolean; morning?: string; midday?: string; evening?: string };
      if (parts.length === 1 && (lower === "on" || lower === "вкл")) patch = { enabled: true };
      else if (parts.length === 1 && (lower === "off" || lower === "выкл")) patch = { enabled: false };
      else if (parts.length === 1) patch = { enabled: true, morning: parts[0] };
      else if (parts.length === 3) patch = { enabled: true, morning: parts[0], midday: parts[1], evening: parts[2] };
      else throw new Error("Укажи `on`, `off`, одно время утра или три времени `09:00 14:00 21:00`.");
      const next = await deps.scheduler.setCheckinSettings(userId, patch);
      const state = next.enabled ? "включены" : "выключены";
      await deps.telegram.sendMessageSafe(
        chatId,
        `Чек-ины: *${state}* (${next.morning}, ${next.midday}, ${next.evening}).`,
      );
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Укажи `on`, `off` или три времени `09:00 14:00 21:00`."));
    }
    return { handled: true };
  }

  if (cmd.name === "remind") {
    try {
      const rem = await deps.scheduler.scheduleReminderFromCommand(userId, cmd.args);
      const tz = await deps.scheduler.getTimezone(userId);
      const suffix = rem.rruleInterval === "daily" ? " (ежедневно)" : "";
      await deps.telegram.sendMessageSafe(chatId, `Напоминание \`#${rem.id}\` на \`${formatLocalDateTime(rem.runAtUtc, tz)}\` (${tz})${suffix}: ${rem.text}`);
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Не удалось создать напоминание."));
    }
    return { handled: true };
  }

  if (cmd.name === "reminders") {
    const items = await deps.scheduler.listReminders(userId);
    if (items.length === 0) {
      await deps.telegram.sendMessageSafe(chatId, "Активных напоминаний нет.");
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
      await deps.telegram.sendMessageSafe(chatId, "Использование: `/delremind <id>`.");
      return { handled: true };
    }
    const deleted = await deps.scheduler.deleteReminder(userId, remId);
    await deps.telegram.sendMessageSafe(chatId, deleted ? `Напоминание \`#${remId}\` удалено.` : `Напоминание \`#${remId}\` не найдено.`);
    return { handled: true };
  }

  if (cmd.name === "tz") {
    if (!cmd.args) {
      await deps.telegram.sendMessageSafe(chatId, `Текущий часовой пояс: \`${await deps.scheduler.getTimezone(userId)}\``);
      return { handled: true };
    }
    try {
      await deps.telegram.sendMessageSafe(chatId, `Часовой пояс обновлён: \`${await deps.scheduler.setTimezone(userId, cmd.args)}\`.`);
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Неизвестный часовой пояс."));
    }
    return { handled: true };
  }

  if (cmd.name === "digest") {
    if (!cmd.args) {
      const s = await deps.scheduler.getDigestSettings(userId);
      await deps.telegram.sendMessageSafe(chatId, `Утренний чек-ин/дайджест: *${s.enabled ? "включён" : "выключен"}* в \`${s.timeHhmm}\`.`);
      return { handled: true };
    }
    try {
      const s = await deps.scheduler.setDigestSettings(userId, cmd.args);
      await deps.telegram.sendMessageSafe(chatId, `Утренний чек-ин/дайджест: *${s.enabled ? "включён" : "выключен"}* (время \`${s.timeHhmm}\`).`);
    } catch (err) {
      await deps.telegram.sendMessageSafe(chatId, toSafeUserError(err, "Неверный параметр для /digest."));
    }
    return { handled: true };
  }

  return { handled: false };
}
