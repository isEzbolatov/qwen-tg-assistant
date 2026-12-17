import { loadAppConfig, type RuntimeEnv } from "./config/env";
import { CloudflareLLMRouter } from "./llm/router";
import { AssistantService } from "./services/assistant";
import { MemoryService } from "./services/memory";
import { SchedulerService } from "./services/scheduler";
import { SearchService } from "./services/search";
import { D1Storage } from "./storage/d1";
import { authorizePrivateMessage, verifyWebhookSecret } from "./telegram/auth";
import { handleAuthorizedCallback } from "./telegram/callbackHandlers";
import { handleAuthorizedMessage, type TelegramUpdate } from "./telegram/chatHandlers";
import { TelegramClient } from "./telegram/client";
import { buildPlanCard } from "./telegram/keyboards";
import { handleWebAppApi } from "./webapp/apiHandlers";
import { serveWebAppPage } from "./webapp/pageHtml";

const WEBHOOK_WALL_BUDGET_MS = 24_000;

interface WorkerServices {
  readonly config: ReturnType<typeof loadAppConfig>;
  readonly storage: D1Storage;
  readonly scheduler: SchedulerService;
  readonly assistant: AssistantService;
  readonly memory: MemoryService;
  readonly telegram: TelegramClient;
  readonly appBaseUrl: string;
}

function createServices(env: RuntimeEnv): WorkerServices {
  const config = loadAppConfig(env);
  const storage = new D1Storage(env.DB);
  const router = new CloudflareLLMRouter(config, env.AI);
  const memory = new MemoryService(storage, router);
  const search = new SearchService(config.tavilyApiKey);
  const scheduler = new SchedulerService(storage, router, config, memory);
  const assistant = new AssistantService({ storage, router, memory, scheduler, search, config, ai: env.AI });
  const telegram = new TelegramClient(config.telegramBotToken);
  return { config, storage, scheduler, assistant, memory, telegram, appBaseUrl: config.appBaseUrl };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const { pathname } = new URL(request.url);
      if (pathname === "/health" && (request.method === "GET" || request.method === "HEAD")) {
        return Response.json({ status: "ok" });
      }
      if (pathname === "/app") {
        return serveWebAppPage(request.method);
      }
      if (pathname.startsWith("/api/")) {
        const services = createServices(env);
        return await handleWebAppApi(request, services);
      }
      if (pathname !== "/webhook") {
        return Response.json({ error: "Not Found" }, { status: 404 });
      }
      if (request.method !== "POST") {
        return Response.json({ error: "Method Not Allowed" }, { status: 405 });
      }

      const services = createServices(env);
      const validSecret = await verifyWebhookSecret(
        request.headers.get("X-Telegram-Bot-Api-Secret-Token"),
        services.config.webhookSecret,
      );
      if (!validSecret) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }

      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        return Response.json({ error: "Bad Request" }, { status: 400 });
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return Response.json({ error: "Bad Request" }, { status: 400 });
      }

      const update = rawBody as TelegramUpdate;
      if (update.callback_query) {
        const cb = update.callback_query;
        const userId = authorizePrivateMessage(cb.message?.chat?.type, cb.from?.id, services.config);
        if (userId === null) return Response.json({ ok: true });
        if (typeof update.update_id === "number" && Number.isSafeInteger(update.update_id)) {
          const claimed = await services.storage.claimUpdate(update.update_id);
          if (!claimed) return Response.json({ ok: true, duplicate: true });
        }
        ctx.waitUntil(handleAuthorizedCallback(cb, userId, services));
        return Response.json({ ok: true });
      }

      const message = update.message;
      if (!message) return Response.json({ ok: true });

      const userId = authorizePrivateMessage(message.chat?.type, message.from?.id, services.config);
      if (userId === null) return Response.json({ ok: true });

      if (typeof update.update_id === "number" && Number.isSafeInteger(update.update_id)) {
        const claimed = await services.storage.claimUpdate(update.update_id);
        if (!claimed) return Response.json({ ok: true, duplicate: true });
      }

      const deadlineMs = Date.now() + WEBHOOK_WALL_BUDGET_MS;
      const chatId = typeof message.chat?.id === "number" ? message.chat.id : userId;
      ctx.waitUntil(
        (async () => {
          try {
            const bgTask = await handleAuthorizedMessage(message, userId, services, deadlineMs);
            if (bgTask) await bgTask;
          } catch (err) {
            console.error(JSON.stringify({ event: "webhook_waituntil_error", detail: err instanceof Error ? err.name : "Error" }));
            await services.telegram
              .sendMessageSafe(chatId, "Произошёл временный сбой. Попробуй повторить запрос.")
              .catch(() => {});
          }
        })(),
      );
      return Response.json({ ok: true });
    } catch (err) {
      console.error(JSON.stringify({ event: "worker_fetch_error", detail: err instanceof Error ? err.name : "Error" }));
      return Response.json({ error: "Internal Error" }, { status: 500 });
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    try {
      const services = createServices(env);
      await services.scheduler.runDueJobs(async (uid, text, hint) => {
        if (hint?.kind === "checkin") {
          const snapshot = await services.storage.getTodayTasksSnapshot(uid, hint.localDate);
          await services.telegram.sendMessageSafe(uid, text, buildPlanCard(snapshot, services.appBaseUrl));
          return;
        }
        await services.telegram.sendMessageSafe(uid, text);
      });
    } catch (err) {
      console.error(JSON.stringify({ event: "worker_cron_error", detail: err instanceof Error ? err.name : "Error" }));
    }
  },
} satisfies ExportedHandler<Env>;
