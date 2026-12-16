export const MAX_TELEGRAM_MESSAGE_LEN = 4000;

const BOT_TOKEN_PATH_RE = /\/bot[^/\s]+/gi;

export function maskBotToken(raw: string): string {
  return raw.replace(BOT_TOKEN_PATH_RE, "/bot[REDACTED]");
}

export function parsePositiveIntId(raw: string): number | null {
  const cleaned = raw.trim().replace(/^#/, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

const BLOCKED_ERROR_NAMES = new Set([
  "TypeError", "SyntaxError", "RangeError", "ReferenceError", "URIError",
  "EvalError", "TimeoutError", "AbortError", "SqliteError", "DOMException",
]);
const BLOCKED_MSG_RE = /D1_|SQLITE_|no such table|constraint failed|Invalid ISO|internal/i;

export function toSafeUserError(err: unknown, fallback: string): string {
  if (!(err instanceof Error) || BLOCKED_ERROR_NAMES.has(err.name)) return fallback;
  const msg = maskBotToken(err.message);
  if (!msg || BLOCKED_MSG_RE.test(msg)) return fallback;
  return msg.slice(0, 300);
}

/** Split long replies into Telegram-sized chunks on paragraph, line, or word boundaries. */
export function splitMessage(text: string, maxLen = MAX_TELEGRAM_MESSAGE_LEN): string[] {
  if (!Number.isInteger(maxLen) || maxLen <= 0) throw new Error("maxLen must be a positive integer.");
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;
  const minSplit = Math.max(1, Math.floor(maxLen / 2));

  while (remaining.length > maxLen) {
    const window = remaining.slice(0, maxLen);
    let splitAt = -1;
    for (const sep of ["\n\n", "\n", " "]) {
      const pos = window.lastIndexOf(sep);
      if (pos >= minSplit) {
        splitAt = pos + sep.length;
        break;
      }
    }
    if (splitAt === -1) splitAt = maxLen;
    const chunk = remaining.slice(0, splitAt).trimEnd();
    if (chunk) chunks.push(chunk);
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining) chunks.push(remaining);
  return chunks.length > 0 ? chunks : [text.slice(0, maxLen)];
}
