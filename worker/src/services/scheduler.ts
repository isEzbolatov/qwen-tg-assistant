import type { AppConfig } from "../config/env";
import type { LLMRouter } from "../llm/types";
import type { ReminderRecord, Storage } from "../storage/models";
import {
  advanceDailyRun,
  buildDigestPrompts,
  getLocalParts,
  parseDigestTime,
  parseReminderWhen,
  parseTimezoneExpr,
  resolveZone,
  splitRemindArgs,
} from "./scheduleParse";

export type Notifier = (userId: number, text: string) => Promise<void>;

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

/** Stateless Cloudflare cron/user scheduler for reminders, digests, and update dedup pruning. */
export class SchedulerService {
  constructor(
    private readonly storage: Storage,
    private readonly llm: LLMRouter,
    private readonly config: AppConfig,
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
    await this.storage.setSetting(userId, SETTING_DIGEST_ENABLED, enabled ? "1" : "0");
    if (timeHhmm !== null) {
      await this.storage.setSetting(userId, SETTING_DIGEST_TIME, timeHhmm);
    }
    return this.getDigestSettings(userId);
  }

  async scheduleReminder(
    userId: number,
    whenExpr: string,
    text: string,
    nowUtc = new Date(),
  ): Promise<ReminderRecord> {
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
      let nextRunIso: string | null = null;
      if (rem.rruleInterval === "daily") {
        const tz = await this.getTimezone(rem.userId);
        nextRunIso = advanceDailyRun(rem.runAtUtc, tz, nowUtc).toISOString();
      }
      await this.storage.markReminderSent(rem.id, nextRunIso, nowIso);
      sent += 1;
    }
    return sent;
  }

  private async buildDigestText(userId: number, timeZone: string, nowUtc: Date): Promise<string> {
    const nowLocal = getLocalParts(nowUtc, timeZone);
    const todayDate = toLocalDateStr(nowLocal.year, nowLocal.month, nowLocal.day);
    const todayLines: string[] = [];
    for (const rem of await this.storage.listReminders(userId)) {
      const rp = getLocalParts(new Date(rem.runAtUtc), timeZone);
      if (toLocalDateStr(rp.year, rp.month, rp.day) === todayDate) {
        todayLines.push(`- ${pad2(rp.hour)}:${pad2(rp.minute)} — ${rem.text}`);
      }
    }
    const { prompt, fallback } = buildDigestPrompts(nowLocal, todayLines);
    try {
      const resp = await this.llm.chat({
        messages: [{ role: "user", content: prompt }],
        disableThinking: true,
        preferFast: true,
      });
      return resp.text.trim() || fallback;
    } catch (err) {
      console.warn(JSON.stringify({ event: "digest_llm_fallback", detail: err instanceof Error ? err.name : "Error" }));
      return fallback;
    }
  }

  private async processDueDigests(notifier: Notifier, nowUtc: Date): Promise<number> {
    let sent = 0;
    const nowIso = nowUtc.toISOString();
    const userIds = Array.from(this.config.allowedUserIds).sort((a, b) => a - b);
    for (const uid of userIds) {
      const settings = await this.getDigestSettings(uid);
      if (!settings.enabled) continue;
      const tz = await this.getTimezone(uid);
      const local = getLocalParts(nowUtc, tz);
      const localDate = toLocalDateStr(local.year, local.month, local.day);
      const localHhmm = `${pad2(local.hour)}:${pad2(local.minute)}`;
      if (localHhmm < settings.timeHhmm || (await this.storage.hasDigestForDate(uid, localDate))) {
        continue;
      }
      const text = await this.buildDigestText(uid, tz, nowUtc);
      try {
        await notifier(uid, text);
      } catch (err) {
        console.warn(JSON.stringify({ event: "digest_notify_failed", detail: err instanceof Error ? err.name : "Error" }));
        continue;
      }
      await this.storage.markDigestSent(uid, localDate, nowIso);
      sent += 1;
    }
    return sent;
  }

  async runDueJobs(notifier: Notifier, nowUtc = new Date()): Promise<number> {
    const remindersSent = await this.processDueReminders(notifier, nowUtc);
    const digestsSent = await this.processDueDigests(notifier, nowUtc);
    try {
      await this.storage.pruneOldUpdates(new Date(nowUtc.getTime() - PRUNE_UPDATES_AGE_MS).toISOString());
    } catch (err) {
      console.warn(JSON.stringify({ event: "prune_updates_failed", detail: err instanceof Error ? err.name : "Error" }));
    }
    return remindersSent + digestsSent;
  }
}
