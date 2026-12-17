import type { AppConfig } from "../config/env";
import type { SchedulerService } from "../services/scheduler";
import { VALID_TASK_PRIORITIES, type Storage, type TaskPriority } from "../storage/models";
import { verifyTelegramInitData, WebAppAuthError } from "./initDataAuth";

export interface WebAppApiDeps {
  readonly config: AppConfig;
  readonly storage: Storage;
  readonly scheduler: SchedulerService;
}

class ApiHttpError extends Error {
  constructor(
    readonly status: 400 | 404 | 405 | 413,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

const MAX_API_BODY_BYTES = 16 * 1024;
const TASK_TOGGLE_RE = /^\/api\/tasks\/(\d+)\/toggle$/;
const TASK_ID_RE = /^\/api\/tasks\/(\d+)$/;
const HABIT_TOGGLE_RE = /^\/api\/habits\/(\d+)\/toggle$/;
const HABIT_LOG_RE = /^\/api\/habits\/(\d+)\/log$/;
const HABIT_ID_RE = /^\/api\/habits\/(\d+)$/;
const YEAR_RE = /^\d{4}$/;
const UTF8 = new TextEncoder();

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function isExpectedValidationError(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const msg = err.message.trim();
  if (/^(Название задачи|Название привычки|Некорректн|Unsupported task priority)/.test(msg)) {
    return msg.slice(0, 200);
  }
  return null;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const lenHeader = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(lenHeader) && lenHeader > MAX_API_BODY_BYTES) {
    throw new ApiHttpError(413, "Слишком большой размер запроса.");
  }
  const raw = await request.text();
  if (UTF8.encode(raw).byteLength > MAX_API_BODY_BYTES) {
    throw new ApiHttpError(413, "Слишком большой размер запроса.");
  }
  let parsed: unknown;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    throw new ApiHttpError(400, "Некорректный JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiHttpError(400, "Ожидался JSON-объект.");
  }
  return parsed as Record<string, unknown>;
}

function parsePositiveId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ApiHttpError(400, "Некорректный числовой ID.");
  }
  return id;
}

async function buildDashboardPayload(userId: number, deps: WebAppApiDeps) {
  const [timezone, todayDate] = await Promise.all([
    deps.scheduler.getTimezone(userId),
    deps.scheduler.getTodayLocalDate(userId),
  ]);
  const [snapshot, habits] = await Promise.all([
    deps.storage.getTodayTasksSnapshot(userId, todayDate),
    deps.storage.listHabitsForDate(userId, todayDate),
  ]);
  return {
    todayDate: snapshot.todayDate,
    timezone,
    tasks: snapshot.tasks,
    overdueCount: snapshot.overdueCount,
    habits,
  };
}

/** Authenticates Telegram Mini App requests via `Authorization: tma <initData>` and serves dashboard CRUD. */
export async function handleWebAppApi(request: Request, deps: WebAppApiDeps): Promise<Response> {
  try {
    const authHeader = request.headers.get("Authorization") ?? "";
    const match = /^tma\s+([\s\S]+)$/i.exec(authHeader.trim());
    if (!match || !match[1]) {
      return jsonResp({ error: "Требуется авторизация Telegram Mini App." }, 401);
    }

    const { userId } = await verifyTelegramInitData(match[1], deps.config.telegramBotToken, deps.config.allowedUserIds);
    const reqUrl = new URL(request.url);
    const { pathname } = reqUrl;
    const method = request.method.toUpperCase();

    if (pathname === "/api/dashboard") {
      if (method !== "GET") throw new ApiHttpError(405, "Method Not Allowed");
      return jsonResp(await buildDashboardPayload(userId, deps), 200);
    }

    if (pathname === "/api/yearly") {
      if (method !== "GET") throw new ApiHttpError(405, "Method Not Allowed");
      const todayDate = await deps.scheduler.getTodayLocalDate(userId);
      const rawYear = reqUrl.searchParams.get("year");
      let year = Number(todayDate.slice(0, 4));
      if (rawYear !== null) {
        if (!YEAR_RE.test(rawYear)) throw new ApiHttpError(400, "Некорректный год (ожидается YYYY).");
        year = Number(rawYear);
      }
      return jsonResp(await deps.storage.getYearlyHabitSummary(userId, year, todayDate), 200);
    }

    if (pathname === "/api/tasks") {
      if (method !== "POST") throw new ApiHttpError(405, "Method Not Allowed");
      const body = await readJsonBody(request);
      if (typeof body.title !== "string") throw new ApiHttpError(400, "Поле title обязательно.");
      if (body.dueTime !== undefined && body.dueTime !== null && typeof body.dueTime !== "string") {
        throw new ApiHttpError(400, "Поле dueTime должно быть строкой ЧЧ:ММ.");
      }
      let priority: TaskPriority = "normal";
      if (body.priority !== undefined) {
        if (typeof body.priority !== "string" || !VALID_TASK_PRIORITIES.has(body.priority)) {
          throw new ApiHttpError(400, "Некорректный приоритет задачи.");
        }
        priority = body.priority as TaskPriority;
      }
      const todayDate = await deps.scheduler.getTodayLocalDate(userId);
      await deps.storage.addTask(userId, body.title, {
        dueDate: todayDate,
        dueTime: typeof body.dueTime === "string" ? body.dueTime : null,
        priority,
      });
      return jsonResp(await buildDashboardPayload(userId, deps), 201);
    }

    if (pathname === "/api/tasks/rollover") {
      if (method !== "POST") throw new ApiHttpError(405, "Method Not Allowed");
      const todayDate = await deps.scheduler.getTodayLocalDate(userId);
      const moved = await deps.storage.rolloverOverdueTasks(userId, todayDate);
      return jsonResp({ moved, ...(await buildDashboardPayload(userId, deps)) }, 200);
    }

    const taskToggleMatch = TASK_TOGGLE_RE.exec(pathname);
    if (taskToggleMatch) {
      if (method !== "POST") throw new ApiHttpError(405, "Method Not Allowed");
      const id = parsePositiveId(taskToggleMatch[1]!);
      const todayDate = await deps.scheduler.getTodayLocalDate(userId);
      const toggled = await deps.storage.toggleTask(userId, id, todayDate);
      if (!toggled.found) throw new ApiHttpError(404, "Задача не найдена.");
      return jsonResp(await buildDashboardPayload(userId, deps), 200);
    }

    const taskIdMatch = TASK_ID_RE.exec(pathname);
    if (taskIdMatch) {
      if (method !== "DELETE") throw new ApiHttpError(405, "Method Not Allowed");
      const id = parsePositiveId(taskIdMatch[1]!);
      const deleted = await deps.storage.deleteTask(userId, id);
      if (!deleted) throw new ApiHttpError(404, "Задача не найдена.");
      return jsonResp(await buildDashboardPayload(userId, deps), 200);
    }

    if (pathname === "/api/habits") {
      if (method !== "POST") throw new ApiHttpError(405, "Method Not Allowed");
      const body = await readJsonBody(request);
      if (typeof body.title !== "string") throw new ApiHttpError(400, "Поле title обязательно.");
      await deps.storage.addHabit(userId, body.title);
      return jsonResp(await buildDashboardPayload(userId, deps), 201);
    }

    const habitLogMatch = HABIT_LOG_RE.exec(pathname);
    if (habitLogMatch) {
      if (method !== "POST") throw new ApiHttpError(405, "Method Not Allowed");
      const id = parsePositiveId(habitLogMatch[1]!);
      const body = await readJsonBody(request);
      if (typeof body.value !== "number" || !Number.isInteger(body.value) || body.value < 0 || body.value > 10_000) {
        throw new ApiHttpError(400, "Поле value должно быть целым числом от 0 до 10000.");
      }
      const todayDate = await deps.scheduler.getTodayLocalDate(userId);
      const logged = await deps.storage.logHabitValue(userId, id, todayDate, body.value);
      if (!logged.found) throw new ApiHttpError(404, "Ежедневная задача не найдена.");
      return jsonResp(await buildDashboardPayload(userId, deps), 200);
    }

    const habitToggleMatch = HABIT_TOGGLE_RE.exec(pathname);
    if (habitToggleMatch) {
      if (method !== "POST") throw new ApiHttpError(405, "Method Not Allowed");
      const id = parsePositiveId(habitToggleMatch[1]!);
      const todayDate = await deps.scheduler.getTodayLocalDate(userId);
      const toggled = await deps.storage.toggleHabit(userId, id, todayDate);
      if (!toggled.found) throw new ApiHttpError(404, "Привычка не найдена.");
      return jsonResp(await buildDashboardPayload(userId, deps), 200);
    }

    const habitIdMatch = HABIT_ID_RE.exec(pathname);
    if (habitIdMatch) {
      if (method !== "DELETE") throw new ApiHttpError(405, "Method Not Allowed");
      const id = parsePositiveId(habitIdMatch[1]!);
      const deleted = await deps.storage.deleteHabit(userId, id);
      if (!deleted) throw new ApiHttpError(404, "Привычка не найдена.");
      return jsonResp(await buildDashboardPayload(userId, deps), 200);
    }

    throw new ApiHttpError(404, "Not Found");
  } catch (err) {
    if (err instanceof WebAppAuthError) return jsonResp({ error: err.message }, err.status);
    if (err instanceof ApiHttpError) return jsonResp({ error: err.message }, err.status);
    const valMsg = isExpectedValidationError(err);
    if (valMsg) return jsonResp({ error: valMsg }, 400);
    console.error(JSON.stringify({ event: "webapp_api_error", detail: err instanceof Error ? err.name : "Error" }));
    return jsonResp({ error: "Внутренняя ошибка сервера." }, 500);
  }
}
