import type { SchedulerService } from "../services/scheduler";
import type { Storage } from "../storage/models";
import type { TelegramSender } from "./client";
import { buildPlanCard, formatPlanMessageText, isPlanCardMessage } from "./keyboards";

export interface TelegramCallbackQuery {
  readonly id: string;
  readonly from?: { readonly id?: number };
  readonly message?: {
    readonly message_id?: number;
    readonly chat?: { readonly id?: number; readonly type?: string };
    readonly text?: string;
  };
  readonly data?: string;
}

export interface CallbackHandlerDeps {
  readonly telegram: TelegramSender;
  readonly storage: Storage;
  readonly scheduler: SchedulerService;
  readonly appBaseUrl: string;
}

const TOGGLE_TASK_RE = /^t:tog:(\d+)$/;

/** Handles inline task checkbox, yesterday rollover, and refresh callbacks in-place. */
export async function handleAuthorizedCallback(
  cb: TelegramCallbackQuery,
  userId: number,
  deps: CallbackHandlerDeps,
): Promise<void> {
  let toast: string | undefined;
  try {
    const chatId = typeof cb.message?.chat?.id === "number" ? cb.message.chat.id : userId;
    const messageId = cb.message?.message_id;
    const data = cb.data ?? "";
    const toggleMatch = TOGGLE_TASK_RE.exec(data);

    if (!toggleMatch && data !== "t:roll" && data !== "t:ref") {
      toast = "Кнопка устарела";
      return;
    }

    const todayDate = await deps.scheduler.getTodayLocalDate(userId);
    if (toggleMatch) {
      const taskId = Number(toggleMatch[1]);
      if (!Number.isSafeInteger(taskId) || taskId <= 0) {
        toast = "Задача не найдена";
        return;
      }
      const res = await deps.storage.toggleTask(userId, taskId, todayDate);
      if (!res.found) {
        toast = "Задача уже удалена";
      } else {
        toast = res.status === "done" ? "Отмечено выполненным ✅" : "Возвращено в план ⬜";
      }
    } else if (data === "t:roll") {
      const moved = await deps.storage.rolloverOverdueTasks(userId, todayDate);
      toast = moved > 0 ? `Перенесено задач: ${moved}` : "Просроченных задач не осталось";
    } else {
      toast = "План обновлён";
    }

    if (typeof messageId !== "number" || !Number.isSafeInteger(messageId)) return;
    const snapshot = await deps.storage.getTodayTasksSnapshot(userId, todayDate);
    const markup = buildPlanCard(snapshot, deps.appBaseUrl);

    if (isPlanCardMessage(cb.message?.text)) {
      await deps.telegram.editMessageText?.(chatId, messageId, formatPlanMessageText(snapshot), markup);
    } else {
      await deps.telegram.editMessageReplyMarkup?.(chatId, messageId, markup);
    }
  } catch (err) {
    console.error(JSON.stringify({ event: "callback_handler_error", detail: err instanceof Error ? err.name : "Error" }));
    toast = "Не удалось обновить задачу";
  } finally {
    if (cb.id) await deps.telegram.answerCallbackQuery?.(cb.id, toast);
  }
}
