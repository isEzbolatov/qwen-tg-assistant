import type { AppConfig } from "../config/env";
import type { LLMRouter } from "../llm/types";
import type { AddTaskOptions, CheckinSlot, ReminderRecord, Storage, TaskRecord, TaskStatus } from "../storage/models";
import {
  buildCheckinPromptAndFallback,
  getCheckinSettings,
  resolveActiveCheckinSlot,
  setCheckinSettings,
  type CheckinSettings,
  type CheckinSettingsPatch,
} from "./checkins";
import type { MemoryService } from "./memory";
import {
  advanceDailyRun,
  getLocalParts,
  parseDigestTime,
  parseReminderWhen,
  parseTimezoneExpr,
  resolveZone,
  splitRemindArgs,
} from "./scheduleParse";

export interface NotifierHint {
  readonly kind: "checkin";
  readonly localDate: string;
}

export type Notifier = (userId: number, text: string, hint?: NotifierHint) => Promise<void>;

export interface DigestSettings {
  readonly enabled: boolean;
  readonly timeHhmm: string;
}

const SETTING_TIMEZONE = "timezone";
const SETTING_DIGEST_ENABLED = "digest_enabled";
const SETTING_DIGEST_TIME = "digest_time";
const MAX_REMINDER_TEXT_LEN = 500;
const PRUNE_UPDATES_AGE_MS = 7 * 86_400_000;
const pad2 = (n: number): string => String(n).padStart(2, "0");
const toLocalDateStr = (y: number, m: number, d: number): string => `${y}-${pad2(m)}-${pad2(d)}`;

/** Stateless Cloudflare cron/user scheduler for reminders, tasks, daily consolidation, and 3x check-ins. */
export class SchedulerService {
  constructor(
    private readonly storage: Storage,
    private readonly llm: LLMRouter,
    private readonly config: AppConfig,
    private readonly memory?: MemoryService,
  ) {}

  async getTimezone(userId: number): Promise<string> {
    const saved = await this.storage.getSetting(userId, SETTING_TIMEZONE);
    return resolveZone(saved, this.config.defaultTimezone);
  }

  async setTimezone(userId: number, tzExpr: string): Promise<string> {
    const normalized = parseTimezoneExpr(tzExpr);
    await this.storage.setSetting(userId, SETTING_TIMEZONE, normalized);
    return normalized;
  }

  async getDigestSettings(userId: number): Promise<DigestSettings> {
    const rawEnabled = await this.storage.getSetting(userId, SETTING_DIGEST_ENABLED);
    const rawTime = await this.storage.getSetting(userId, SETTING_DIGEST_TIME);
    return {
      enabled: rawEnabled === null ? true : rawEnabled !== "0",
      timeHhmm: (rawTime ?? "").trim() || this.config.defaultDigestTime,
    };
  }

  async setDigestSettings(userId: number, value: string): Promise<DigestSettings> {
    const { enabled, timeHhmm } = parseDigestTime(value);
    const next = await setCheckinSettings(this.storage, userId, this.config.defaultDigestTime, {
      enabled,
      ...(timeHhmm !== null ? { morning: timeHhmm } : {}),
    });
    return { enabled: next.enabled, timeHhmm: next.morning };
  }

  getCheckinSettings(userId: number): Promise<CheckinSettings> {
    return getCheckinSettings(this.storage, userId, this.config.defaultDigestTime);
  }

  setCheckinSettings(userId: number, patch: CheckinSettingsPatch): Promise<CheckinSettings> {
    return setCheckinSettings(this.storage, userId, this.config.defaultDigestTime, patch);
  }

  async scheduleReminder(userId: number, whenExpr: string, text: string, nowUtc = new Date()): Promise<ReminderRecord> {
    const cleanedText = text.trim().slice(0, MAX_REMINDER_TEXT_LEN).trim();
    if (!cleanedText) throw new Error("Текст напоминания не должен быть пустым.");
    const tz = await this.getTimezone(userId);
    const { runAtUtc, rruleInterval } = parseReminderWhen(whenExpr, tz, nowUtc);
    const runAtIso = runAtUtc.toISOString();
    const createdAtIso = nowUtc.toISOString();
    const id = await this.storage.addReminder(userId, cleanedText, runAtIso, rruleInterval, createdAtIso);
    return { id, userId, text: cleanedText, runAtUtc: runAtIso, rruleInterval, createdAt: createdAtIso };
  }

  scheduleReminderFromCommand(userId: number, rawArgs: string, nowUtc = new Date()): Promise<ReminderRecord> {
    const { whenExpr, text } = splitRemindArgs(rawArgs);
    return this.scheduleReminder(userId, whenExpr, text, nowUtc);
  }

  listReminders(userId: number): Promise<ReminderRecord[]> {
    return this.storage.listReminders(userId);
  }

  async deleteReminder(userId: number, reminderId: number): Promise<boolean> {
    if (!Number.isInteger(reminderId) || reminderId <= 0) return false;
    return this.storage.deleteReminder(userId, reminderId);
  }

  async getTodayLocalDate(userId: number, nowUtc = new Date()): Promise<string> {
    const local = getLocalParts(nowUtc, await this.getTimezone(userId));
    return toLocalDateStr(local.year, local.month, local.day);
  }

  addTask(userId: number, title: string, opts?: AddTaskOptions): Promise<number> {
    return this.storage.addTask(userId, title, opts);
  }

  listTasks(userId: number, status?: TaskStatus, dueDate?: string): Promise<TaskRecord[]> {
    return this.storage.listTasks(userId, status, dueDate);
  }

  async completeTask(userId: number, taskId: number, completedDate?: string): Promise<boolean> {
    if (!Number.isInteger(taskId) || taskId <= 0) return false;
    const dateStr = completedDate ?? (await this.getTodayLocalDate(userId));
    return this.storage.completeTask(userId, taskId, dateStr);
  }

  private async processDueReminders(notifier: Notifier, nowUtc: Date): Promise<number> {
    let sent = 0;
    const nowIso = nowUtc.toISOString();
    for (const rem of await this.storage.getDueReminders(nowIso)) {
      try {
        await notifier(rem.userId, `⏰ Напоминание: ${rem.text}`);
      } catch (err) {
        console.warn(JSON.stringify({ event: "reminder_notify_failed", id: rem.id, detail: err instanceof Error ? err.name : "Error" }));
        continue;
      }
      const nextRunIso =
        rem.rruleInterval === "daily"
          ? advanceDailyRun(rem.runAtUtc, await this.getTimezone(rem.userId), nowUtc).toISOString()
          : null;
      await this.storage.markReminderSent(rem.id, nextRunIso, nowIso);
      sent += 1;
    }
    return sent;
  }

  private async buildCheckinText(userId: number, slot: CheckinSlot, timeZone: string, nowUtc: Date): Promise<string> {
    const nowLocal = getLocalParts(nowUtc, timeZone);
    const todayDate = toLocalDateStr(nowLocal.year, nowLocal.month, nowLocal.day);
    const [allTasks, allReminders, latestConsolidation] = await Promise.all([
      this.storage.listTasks(userId, "todo"),
      slot === "morning" ? this.storage.listReminders(userId) : Promise.resolve([]),
      slot === "morning" ? this.storage.getLatestConsolidation(userId) : Promise.resolve(null),
    ]);
    const todayTasks = allTasks.filter((t) => !t.dueDate || t.dueDate <= todayDate);
    const todayRemLines: string[] = [];
    for (const rem of allReminders) {
      const rp = getLocalParts(new Date(rem.runAtUtc), timeZone);
      if (toLocalDateStr(rp.year, rp.month, rp.day) === todayDate) {
        todayRemLines.push(`- ${pad2(rp.hour)}:${pad2(rp.minute)} — ${rem.text}`);
      }
    }
    const { prompt, fallback } = buildCheckinPromptAndFallback(slot, nowLocal, todayTasks, todayRemLines, latestConsolidation);
    try {
      const resp = await this.llm.chat({
        messages: [{ role: "user", content: prompt }],
        disableThinking: true,
        preferFast: true,
      });
      return resp.text.trim() || fallback;
    } catch (err) {
      console.warn(JSON.stringify({ event: "digest_llm_fallback", slot, detail: err instanceof Error ? err.name : "Error" }));
      return fallback;
    }
  }

  private async processUserCheckinsAndTasks(notifier: Notifier, nowUtc: Date): Promise<number> {
    let sent = 0;
    const nowIso = nowUtc.toISOString();
    const userIds = Array.from(this.config.allowedUserIds).sort((a, b) => a - b);
    for (const uid of userIds) {
      const tz = await this.getTimezone(uid);
      const local = getLocalParts(nowUtc, tz);
      const localDate = toLocalDateStr(local.year, local.month, local.day);
      const localHhmm = `${pad2(local.hour)}:${pad2(local.minute)}`;

      for (const task of await this.storage.getDueTasks(uid, localDate, localHhmm)) {
        try {
          await notifier(uid, `📌 Напоминание по задаче (#${task.id}): ${task.title}`);
        } catch (err) {
          console.warn(JSON.stringify({ event: "task_notify_failed", id: task.id, detail: err instanceof Error ? err.name : "Error" }));
          continue;
        }
        await this.storage.markTaskReminded(uid, task.id, nowIso);
        sent += 1;
      }

      if (this.memory && localHhmm >= "04:00") {
        try { await this.memory.consolidateForDate(uid, localDate); }
        catch (err) { console.warn(JSON.stringify({ event: "consolidate_cron_failed", detail: err instanceof Error ? err.name : "Error" })); }
      }

      const settings = await this.getCheckinSettings(uid);
      if (!settings.enabled) continue;
      const slot = resolveActiveCheckinSlot(localHhmm, settings);
      if (!slot || (await this.storage.hasCheckinForSlot(uid, localDate, slot))) continue;
      if (slot === "morning" && (await this.storage.hasDigestForDate(uid, localDate))) continue;

      const text = await this.buildCheckinText(uid, slot, tz, nowUtc);
      try {
        await notifier(uid, text, { kind: "checkin", localDate });
      } catch (err) {
        console.warn(JSON.stringify({ event: "checkin_notify_failed", slot, detail: err instanceof Error ? err.name : "Error" }));
        continue;
      }
      await this.storage.markCheckinSent(uid, localDate, slot, nowIso);
      if (slot === "morning") await this.storage.markDigestSent(uid, localDate, nowIso);
      sent += 1;
    }
    return sent;
  }

  async runDueJobs(notifier: Notifier, nowUtc = new Date()): Promise<number> {
    const remindersSent = await this.processDueReminders(notifier, nowUtc);
    const otherSent = await this.processUserCheckinsAndTasks(notifier, nowUtc);
    try {
      await this.storage.pruneOldUpdates(new Date(nowUtc.getTime() - PRUNE_UPDATES_AGE_MS).toISOString());
    } catch (err) {
      console.warn(JSON.stringify({ event: "prune_updates_failed", detail: err instanceof Error ? err.name : "Error" }));
    }
    return remindersSent + otherSent;
  }
}
