import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { loadAppConfig, type RuntimeEnv } from "../src/config/env";
import { authorizePrivateMessage, verifyWebhookSecret } from "../src/telegram/auth";

function makeEnv(overrides: Partial<RuntimeEnv> = {}): RuntimeEnv {
  return {
    ...env,
    TELEGRAM_BOT_TOKEN: "test-bot-token",
    WEBHOOK_SECRET: "secret_token-123",
    ALLOWED_USER_IDS: "1001, 2002",
    ...overrides,
  };
}

describe("Stage 01a: config, auth, and D1 migration", () => {
  it("loads defaults and optional provider keys", () => {
    const cfg = loadAppConfig(makeEnv({ GROQ_API_KEY: " gsk_test " }));
    expect(cfg.allowedUserIds).toEqual(new Set([1001, 2002]));
    expect(cfg.groqApiKey).toBe("gsk_test");
    expect(cfg.defaultModel).toBe("smart");
    expect(cfg.defaultTimezone).toBe("Europe/Moscow");
    expect(cfg.maxHistoryMessages).toBe(20);
    expect(cfg.autoLearn).toBe(true);
  });

  it("rejects missing required fields and invalid config values", () => {
    expect(() => loadAppConfig(makeEnv({ TELEGRAM_BOT_TOKEN: "  " }))).toThrow(/TELEGRAM_BOT_TOKEN/);
    expect(() => loadAppConfig(makeEnv({ WEBHOOK_SECRET: "bad secret!" }))).toThrow(/WEBHOOK_SECRET/);
    expect(() => loadAppConfig(makeEnv({ ALLOWED_USER_IDS: "" }))).toThrow(/ALLOWED_USER_IDS/);
    expect(() => loadAppConfig(makeEnv({ ALLOWED_USER_IDS: "abc" }))).toThrow(/ALLOWED_USER_IDS/);
    expect(() => loadAppConfig(makeEnv({ DEFAULT_TIMEZONE: "Mars/Olympus" }))).toThrow(/DEFAULT_TIMEZONE/);
    expect(() => loadAppConfig(makeEnv({ DEFAULT_DIGEST_TIME: "25:99" }))).toThrow(/DEFAULT_DIGEST_TIME/);
  });

  it("verifies webhook secret in constant time and fails closed on empty values", async () => {
    expect(await verifyWebhookSecret("my-secret_1", "my-secret_1")).toBe(true);
    expect(await verifyWebhookSecret("my-secret_1", "my-secret_2")).toBe(false);
    expect(await verifyWebhookSecret("short", "much-longer-secret")).toBe(false);
    expect(await verifyWebhookSecret("", "")).toBe(false);
    expect(await verifyWebhookSecret(null, "secret")).toBe(false);
    expect(await verifyWebhookSecret("secret", "")).toBe(false);
  });

  it("authorizes only whitelisted users in private chats", () => {
    const cfg = loadAppConfig(makeEnv());
    expect(authorizePrivateMessage("private", 1001, cfg)).toBe(1001);
    expect(authorizePrivateMessage("private", 9999, cfg)).toBeNull();
    expect(authorizePrivateMessage("group", 1001, cfg)).toBeNull();
    expect(authorizePrivateMessage("supergroup", 1001, cfg)).toBeNull();
    expect(authorizePrivateMessage("channel", 1001, cfg)).toBeNull();
    expect(authorizePrivateMessage("private", undefined, cfg)).toBeNull();
  });

  it("applies 0001_init.sql to D1 with all 6 tables and processed_updates index", async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all<{ name: string }>();
    const names = tables.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "digest_log",
        "memories",
        "messages",
        "processed_updates",
        "reminders",
        "settings",
      ]),
    );
    const indexes = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_processed_updates_created_at'",
    ).all<{ name: string }>();
    expect(indexes.results).toHaveLength(1);
  });
});
