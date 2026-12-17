import type { Storage } from "../storage/models";

export interface ActiveFocus {
  readonly taskId: number;
  readonly title: string;
  readonly minutes: 25 | 50;
  readonly startedAtIso: string;
  readonly endsAtIso: string;
  readonly reminderId: number;
}

export class FocusValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class FocusNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

const SETTING_ACTIVE_FOCUS = "active_focus";

function parseStoredFocus(raw: string | null): ActiveFocus | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveFocus> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.taskId !== "number" ||
      typeof parsed.title !== "string" ||
      (parsed.minutes !== 25 && parsed.minutes !== 50) ||
      typeof parsed.startedAtIso !== "string" ||
      typeof parsed.endsAtIso !== "string" ||
      typeof parsed.reminderId !== "number"
    ) {
      return null;
    }
    return {
      taskId: parsed.taskId,
      title: parsed.title,
      minutes: parsed.minutes,
      startedAtIso: parsed.startedAtIso,
      endsAtIso: parsed.endsAtIso,
      reminderId: parsed.reminderId,
    };
  } catch {
    return null;
  }
}

export async function getActiveFocus(
  storage: Storage,
  userId: number,
  nowUtc = new Date(),
): Promise<ActiveFocus | null> {
  const focus = parseStoredFocus(await storage.getSetting(userId, SETTING_ACTIVE_FOCUS));
  if (!focus) return null;
  const endsMs = Date.parse(focus.endsAtIso);
  if (Number.isNaN(endsMs) || endsMs <= nowUtc.getTime()) return null;
  return focus;
}

export async function cancelFocusTimer(storage: Storage, userId: number): Promise<void> {
  const existing = parseStoredFocus(await storage.getSetting(userId, SETTING_ACTIVE_FOCUS));
  if (existing && Number.isInteger(existing.reminderId) && existing.reminderId > 0) {
    await storage.deleteReminder(userId, existing.reminderId);
  }
  await storage.setSetting(userId, SETTING_ACTIVE_FOCUS, "");
}

export async function cancelFocusIfTask(storage: Storage, userId: number, taskId: number): Promise<void> {
  const existing = parseStoredFocus(await storage.getSetting(userId, SETTING_ACTIVE_FOCUS));
  if (existing?.taskId === taskId) {
    await cancelFocusTimer(storage, userId);
  }
}

export async function startFocusTimer(
  storage: Storage,
  userId: number,
  taskId: number,
  minutes: number,
  nowUtc = new Date(),
): Promise<ActiveFocus> {
  if (minutes !== 25 && minutes !== 50) {
    throw new FocusValidationError("Доступны только интервалы фокуса 25 или 50 минут.");
  }
  if (!Number.isSafeInteger(taskId) || taskId <= 0) {
    throw new FocusValidationError("Некорректный идентификатор задачи.");
  }

  const todoTasks = await storage.listTasks(userId, "todo");
  const task = todoTasks.find((t) => t.id === taskId);
  if (!task) {
    throw new FocusNotFoundError("Активная задача не найдена.");
  }

  await cancelFocusTimer(storage, userId);

  const startedAtIso = nowUtc.toISOString();
  const endsAtIso = new Date(nowUtc.getTime() + minutes * 60_000).toISOString();
  const reminderText = `🎯 Фокус (${minutes} мин) завершён: ${task.title}. Закрываем задачу или ещё раунд?`;
  const reminderId = await storage.addReminder(userId, reminderText, endsAtIso, null, startedAtIso);

  const active: ActiveFocus = {
    taskId: task.id,
    title: task.title.slice(0, 120),
    minutes,
    startedAtIso,
    endsAtIso,
    reminderId,
  };
  await storage.setSetting(userId, SETTING_ACTIVE_FOCUS, JSON.stringify(active));
  return active;
}
