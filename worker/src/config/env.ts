const WEBHOOK_SECRET_RE = /^[A-Za-z0-9_-]{1,256}$/;
const DIGEST_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export type RuntimeEnv = Omit<
  Env,
  "DEFAULT_MODEL" | "DEFAULT_TIMEZONE" | "DEFAULT_DIGEST_TIME" | "MAX_HISTORY_MESSAGES" | "AUTO_LEARN" | "APP_BASE_URL"
> & {
  APP_BASE_URL?: string;
  DEFAULT_MODEL?: string;
  DEFAULT_TIMEZONE?: string;
  DEFAULT_DIGEST_TIME?: string;
  MAX_HISTORY_MESSAGES?: string;
  AUTO_LEARN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  WEBHOOK_SECRET?: string;
  ALLOWED_USER_IDS?: string;
  GROQ_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  GEMINI_API_KEY?: string;
  TAVILY_API_KEY?: string;
};

export interface AppConfig {
  readonly telegramBotToken: string;
  readonly webhookSecret: string;
  readonly allowedUserIds: ReadonlySet<number>;
  readonly groqApiKey: string;
  readonly openrouterApiKey: string;
  readonly geminiApiKey: string;
  readonly tavilyApiKey: string;
  readonly defaultModel: string;
  readonly defaultTimezone: string;
  readonly defaultDigestTime: string;
  readonly maxHistoryMessages: number;
  readonly autoLearn: boolean;
  readonly appBaseUrl: string;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  const val = raw?.trim().toLowerCase();
  if (!val) return fallback;
  if (val === "1" || val === "true" || val === "yes" || val === "on") return true;
  if (val === "0" || val === "false" || val === "no" || val === "off") return false;
  throw new Error(`Invalid boolean setting: ${val}`);
}

function parseIntRange(raw: string | undefined, fallback: number, name: string, min: number, max: number): number {
  const val = raw?.trim();
  if (!val) return fallback;
  if (!/^-?\d+$/.test(val)) throw new Error(`${name} must be an integer.`);
  const parsed = Number(val);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }
  return parsed;
}

function parseAllowedUserIds(raw: string | undefined): ReadonlySet<number> {
  const ids = new Set<number>();
  for (const part of (raw ?? "").split(",")) {
    const item = part.trim();
    if (!item) continue;
    if (!/^\d+$/.test(item)) throw new Error("ALLOWED_USER_IDS must contain positive integers.");
    const parsed = Number(item);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error("ALLOWED_USER_IDS contains an invalid user ID.");
    }
    ids.add(parsed);
  }
  if (ids.size === 0) throw new Error("ALLOWED_USER_IDS cannot be empty.");
  return ids;
}

export function loadAppConfig(env: RuntimeEnv): AppConfig {
  const telegramBotToken = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
  if (!telegramBotToken) throw new Error("TELEGRAM_BOT_TOKEN is required.");

  const webhookSecret = (env.WEBHOOK_SECRET ?? "").trim();
  if (!WEBHOOK_SECRET_RE.test(webhookSecret)) {
    throw new Error("WEBHOOK_SECRET must match ^[A-Za-z0-9_-]{1,256}$.");
  }

  const defaultModel = (env.DEFAULT_MODEL ?? "smart").trim() || "smart";
  if (defaultModel.length > 120 || /\s/.test(defaultModel)) {
    throw new Error("DEFAULT_MODEL must be 1..120 chars without whitespace.");
  }

  const defaultTimezone = (env.DEFAULT_TIMEZONE ?? "Europe/Moscow").trim() || "Europe/Moscow";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: defaultTimezone }).format(0);
  } catch {
    throw new Error(`Invalid DEFAULT_TIMEZONE: ${defaultTimezone}`);
  }

  const defaultDigestTime = (env.DEFAULT_DIGEST_TIME ?? "09:00").trim() || "09:00";
  if (!DIGEST_TIME_RE.test(defaultDigestTime)) {
    throw new Error("DEFAULT_DIGEST_TIME must be HH:MM.");
  }

  const rawAppUrl = (env.APP_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (rawAppUrl && (!rawAppUrl.startsWith("https://") || /\s/.test(rawAppUrl))) {
    throw new Error("APP_BASE_URL must start with https://.");
  }

  return {
    telegramBotToken,
    webhookSecret,
    allowedUserIds: parseAllowedUserIds(env.ALLOWED_USER_IDS),
    groqApiKey: (env.GROQ_API_KEY ?? "").trim(),
    openrouterApiKey: (env.OPENROUTER_API_KEY ?? "").trim(),
    geminiApiKey: (env.GEMINI_API_KEY ?? "").trim(),
    tavilyApiKey: (env.TAVILY_API_KEY ?? "").trim(),
    defaultModel,
    defaultTimezone,
    defaultDigestTime,
    maxHistoryMessages: parseIntRange(env.MAX_HISTORY_MESSAGES, 20, "MAX_HISTORY_MESSAGES", 1, 200),
    autoLearn: parseBool(env.AUTO_LEARN, true),
    appBaseUrl: rawAppUrl,
  };
}
