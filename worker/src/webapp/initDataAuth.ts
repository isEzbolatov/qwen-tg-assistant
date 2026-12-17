const TEXT_ENCODER = new TextEncoder();
const MAX_INIT_DATA_LEN = 8192;
const MAX_INIT_DATA_AGE_SEC = 86_400;
const MAX_FUTURE_SKEW_SEC = 60;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const DIGITS_RE = /^\d+$/;

export interface VerifiedWebAppUser {
  readonly userId: number;
  readonly authDate: number;
}

export class WebAppAuthError extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

async function hmacSha256(keyBytes: Uint8Array, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, TEXT_ENCODER.encode(data));
  return new Uint8Array(sig);
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Verifies Telegram Mini App `initData` HMAC-SHA256 signature, `auth_date` freshness,
 * and `ALLOWED_USER_IDS` membership in constant time.
 */
export async function verifyTelegramInitData(
  rawInitData: string,
  botToken: string,
  allowedUserIds: ReadonlySet<number>,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<VerifiedWebAppUser> {
  const trimmed = rawInitData.trim();
  if (!trimmed || trimmed.length > MAX_INIT_DATA_LEN || !botToken) {
    throw new WebAppAuthError(401, "Missing or invalid Telegram auth payload.");
  }

  const params = new URLSearchParams(trimmed);
  const hashHex = params.get("hash") ?? "";
  const authDateRaw = params.get("auth_date") ?? "";
  const userJson = params.get("user") ?? "";
  if (!HEX_SHA256_RE.test(hashHex) || !DIGITS_RE.test(authDateRaw) || !userJson) {
    throw new WebAppAuthError(401, "Incomplete Telegram initData.");
  }

  const pairs: Array<[string, string]> = [];
  for (const [k, v] of params.entries()) {
    if (k !== "hash") pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const secretKey = await hmacSha256(TEXT_ENCODER.encode("WebAppData"), botToken);
  const computed = await hmacSha256(secretKey, dataCheckString);
  const provided = hexToBytes(hashHex);
  if (computed.byteLength !== provided.byteLength || !crypto.subtle.timingSafeEqual(computed, provided)) {
    throw new WebAppAuthError(401, "Invalid Telegram signature.");
  }

  const authDate = Number(authDateRaw);
  if (!Number.isSafeInteger(authDate) || nowSec - authDate > MAX_INIT_DATA_AGE_SEC || authDate > nowSec + MAX_FUTURE_SKEW_SEC) {
    throw new WebAppAuthError(401, "Expired Telegram session. Reopen the dashboard.");
  }

  let parsedUser: unknown;
  try {
    parsedUser = JSON.parse(userJson);
  } catch {
    throw new WebAppAuthError(401, "Invalid Telegram user payload.");
  }
  const rawId =
    parsedUser && typeof parsedUser === "object" && !Array.isArray(parsedUser)
      ? (parsedUser as { id?: unknown }).id
      : undefined;
  if (typeof rawId !== "number" || !Number.isSafeInteger(rawId) || rawId <= 0) {
    throw new WebAppAuthError(401, "Invalid Telegram user ID.");
  }
  if (!allowedUserIds.has(rawId)) {
    throw new WebAppAuthError(403, "Access denied.");
  }
  return { userId: rawId, authDate };
}
