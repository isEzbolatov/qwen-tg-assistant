import { toUtcIso } from "./d1Tasks";
import type { ChatMessage } from "./models";

interface MessageRow {
  id: number;
  user_id: number;
  role: string;
  content: string;
  created_at: string;
}

/** Atomically claims a Telegram update_id for idempotent webhook processing. */
export async function claimUpdateD1(db: D1Database, updateId: number, nowIso: string): Promise<boolean> {
  const res = await db
    .prepare("INSERT OR IGNORE INTO processed_updates (update_id, created_at) VALUES (?, ?)")
    .bind(updateId, toUtcIso(nowIso))
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function pruneOldUpdatesD1(db: D1Database, beforeIso: string): Promise<number> {
  const res = await db.prepare("DELETE FROM processed_updates WHERE created_at < ?").bind(toUtcIso(beforeIso)).run();
  return res.meta?.changes ?? 0;
}

export async function addMessageD1(
  db: D1Database,
  userId: number,
  role: string,
  content: string,
  nowIso: string,
): Promise<void> {
  await db
    .prepare("INSERT INTO messages (user_id, role, content, created_at) VALUES (?, ?, ?, ?)")
    .bind(userId, role, content, toUtcIso(nowIso))
    .run();
}

export async function getRecentMessagesD1(db: D1Database, userId: number, limit: number): Promise<ChatMessage[]> {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const res = await db
    .prepare("SELECT id, user_id, role, content, created_at FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .bind(userId, limit)
    .all<MessageRow>();
  return (res.results ?? []).reverse().map((r) => ({
    id: r.id,
    userId: r.user_id,
    role: r.role,
    content: r.content,
    createdAt: r.created_at,
  }));
}

export async function clearMessagesD1(db: D1Database, userId: number): Promise<number> {
  const res = await db.prepare("DELETE FROM messages WHERE user_id = ?").bind(userId).run();
  return res.meta?.changes ?? 0;
}

export async function hasDigestForDateD1(db: D1Database, userId: number, localDate: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS found FROM digest_log WHERE user_id = ? AND local_date = ?")
    .bind(userId, localDate)
    .first<{ found: number }>();
  return row !== null;
}

export async function markDigestSentD1(
  db: D1Database,
  userId: number,
  localDate: string,
  nowIso: string,
): Promise<void> {
  await db
    .prepare("INSERT OR IGNORE INTO digest_log (user_id, local_date, sent_at) VALUES (?, ?, ?)")
    .bind(userId, localDate, toUtcIso(nowIso))
    .run();
}
