export type MemoryCategory = "rule" | "fact" | "knowledge";
export const VALID_MEMORY_CATEGORIES: ReadonlySet<string> = new Set(["rule", "fact", "knowledge"]);

export type ReminderInterval = "daily";
export const VALID_REMINDER_INTERVALS: ReadonlySet<string> = new Set(["daily"]);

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

export interface Storage {
  claimUpdate(updateId: number, nowIso?: string): Promise<boolean>;
  pruneOldUpdates(beforeIso: string): Promise<number>;
  addMessage(userId: number, role: string, content: string, nowIso?: string): Promise<void>;
  getRecentMessages(userId: number, limit: number): Promise<ChatMessage[]>;
  clearMessages(userId: number): Promise<number>;
  addMemory(userId: number, category: MemoryCategory, content: string, nowIso?: string): Promise<number>;
  listMemories(userId: number): Promise<MemoryRecord[]>;
  deleteMemory(userId: number, memoryId: number): Promise<boolean>;
  clearMemories(userId: number): Promise<number>;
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
}
