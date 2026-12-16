import type { AppConfig } from "../config/env";

const TEXT_ENCODER = new TextEncoder();

/** Compare webhook secret header in constant time (fail-closed on empty inputs). */
export async function verifyWebhookSecret(
  headerValue: string | null,
  expectedSecret: string,
): Promise<boolean> {
  if (!headerValue || !expectedSecret) return false;
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(headerValue)),
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(expectedSecret)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

/** Allow only private chats initiated by explicitly whitelisted Telegram user IDs. */
export function authorizePrivateMessage(
  chatType: string | undefined,
  userId: number | undefined,
  config: AppConfig,
): number | null {
  if (chatType !== "private") return null;
  if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) {
    return null;
  }
  return config.allowedUserIds.has(userId) ? userId : null;
}
