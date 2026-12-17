export type MemoryCategory = "rule" | "fact" | "knowledge" | "lesson";
export const VALID_MEMORY_CATEGORIES: ReadonlySet<string> = new Set(["rule", "fact", "knowledge", "lesson"]);

export type ReminderInterval = "daily";
export const VALID_REMINDER_INTERVALS: ReadonlySet<string> = new Set(["daily"]);

export type TaskPriority = "high" | "normal" | "low";
export const VALID_TASK_PRIORITIES: ReadonlySet<string> = new Set(["high", "normal", "low"]);

export type TaskStatus = "todo" | "done";
export type CheckinSlot = "morning" | "midday" | "evening";
export const VALID_CHECKIN_SLOTS: ReadonlySet<string> = new Set(["morning", "midday", "evening"]);

export interface ChatMessage {
  readonly id: number;
  readonly userId: number;
  readonly role: string;
  readonly content: string;
  readonly createdAt: string;
}

export interface MemoryRecord {
  readonly id: number;
  readonly userId: number;
  readonly category: MemoryCategory;
  readonly content: string;
  readonly createdAt: string;
}

export interface ReminderRecord {
  readonly id: number;
  readonly userId: number;
  readonly text: string;
  readonly runAtUtc: string;
  readonly rruleInterval: ReminderInterval | null;
  readonly createdAt: string;
}

export interface TaskRecord {
  readonly id: number;
  readonly userId: number;
  readonly title: string;
  readonly dueDate: string | null;
  readonly dueTime: string | null;
  readonly priority: TaskPriority;
  readonly status: TaskStatus;
  readonly remindedAt: string | null;
  readonly completedDate: string | null;
  readonly createdAt: string;
}

export interface HabitWithStatus {
  readonly id: number;
  readonly userId: number;
  readonly title: string;
  readonly unit: string | null;
  readonly defaultValue: number;
  readonly todayValue: number;
  readonly doneToday: boolean;
  readonly streak: number;
  readonly createdAt: string;
}

export interface HabitYearlySummary {
  readonly id: number;
  readonly title: string;
  readonly unit: string | null;
  readonly yearlyTotal: number;
  readonly streak: number;
}

export interface YearlySummarySnapshot {
  readonly year: number;
  readonly todayDate: string;
  readonly items: readonly HabitYearlySummary[];
}

export interface LogHabitResult {
  readonly found: boolean;
  readonly doneToday: boolean;
  readonly todayValue: number;
  readonly streak: number;
}

export interface TodayTasksSnapshot {
  readonly todayDate: string;
  readonly tasks: readonly TaskRecord[];
  readonly overdueCount: number;
}

export interface ToggleTaskResult {
  readonly found: boolean;
  readonly status: TaskStatus;
}

export interface ToggleHabitResult {
  readonly found: boolean;
  readonly doneToday: boolean;
  readonly streak: number;
}

export interface ConsolidationRecord {
  readonly id: number;
  readonly userId: number;
  readonly localDate: string;
  readonly summary: string;
  readonly createdAt: string;
}

export interface AddTaskOptions {
  readonly dueDate?: string | null;
  readonly dueTime?: string | null;
  readonly priority?: TaskPriority;
  readonly nowIso?: string;
}

export function validateCalendarDate(year: number, month: number, day: number): boolean {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export interface Storage {
  claimUpdate(updateId: number, nowIso?: string): Promise<boolean>;
  pruneOldUpdates(beforeIso: string): Promise<number>;
  addMessage(userId: number, role: string, content: string, nowIso?: string): Promise<void>;
  getRecentMessages(userId: number, limit: number): Promise<ChatMessage[]>;
  clearMessages(userId: number): Promise<number>;
  addMemory(userId: number, category: MemoryCategory, content: string, nowIso?: string): Promise<number>;
  listMemories(userId: number): Promise<MemoryRecord[]>;
  searchMemories(userId: number, query: string, limit?: number): Promise<MemoryRecord[]>;
  deleteMemory(userId: number, memoryId: number): Promise<boolean>;
  clearMemories(userId: number): Promise<number>;
  hasConsolidationForDate(userId: number, localDate: string): Promise<boolean>;
  saveConsolidation(userId: number, localDate: string, summary: string, nowIso?: string): Promise<void>;
  getLatestConsolidation(userId: number): Promise<ConsolidationRecord | null>;
  getSetting(userId: number, key: string): Promise<string | null>;
  setSetting(userId: number, key: string, value: string): Promise<void>;
  addReminder(
    userId: number,
    text: string,
    runAtUtc: string,
    rruleInterval: ReminderInterval | null,
    nowIso?: string,
  ): Promise<number>;
  listReminders(userId: number): Promise<ReminderRecord[]>;
  getDueReminders(nowIso: string): Promise<ReminderRecord[]>;
  markReminderSent(reminderId: number, nextRunAtUtc: string | null, sentAtIso?: string): Promise<void>;
  deleteReminder(userId: number, reminderId: number): Promise<boolean>;
  hasDigestForDate(userId: number, localDate: string): Promise<boolean>;
  markDigestSent(userId: number, localDate: string, nowIso?: string): Promise<void>;
  addTask(userId: number, title: string, opts?: AddTaskOptions): Promise<number>;
  listTasks(userId: number, status?: TaskStatus, dueDate?: string): Promise<TaskRecord[]>;
  completeTask(userId: number, taskId: number, completedDate?: string): Promise<boolean>;
  toggleTask(userId: number, taskId: number, todayDate: string): Promise<ToggleTaskResult>;
  rolloverOverdueTasks(userId: number, todayDate: string): Promise<number>;
  getTodayTasksSnapshot(userId: number, todayDate: string): Promise<TodayTasksSnapshot>;
  deleteTask(userId: number, taskId: number): Promise<boolean>;
  getDueTasks(userId: number, localDate: string, localHhmm: string): Promise<TaskRecord[]>;
  markTaskReminded(userId: number, taskId: number, nowIso?: string): Promise<void>;
  hasCheckinForSlot(userId: number, localDate: string, slot: CheckinSlot): Promise<boolean>;
  markCheckinSent(userId: number, localDate: string, slot: CheckinSlot, nowIso?: string): Promise<void>;
  addHabit(userId: number, title: string, nowIso?: string): Promise<number>;
  listHabitsForDate(userId: number, todayDate: string): Promise<HabitWithStatus[]>;
  toggleHabit(userId: number, habitId: number, todayDate: string, nowIso?: string): Promise<ToggleHabitResult>;
  logHabitValue(userId: number, habitId: number, todayDate: string, value: number, nowIso?: string): Promise<LogHabitResult>;
  getYearlyHabitSummary(userId: number, year: number, todayDate: string): Promise<YearlySummarySnapshot>;
  deleteHabit(userId: number, habitId: number): Promise<boolean>;
}
