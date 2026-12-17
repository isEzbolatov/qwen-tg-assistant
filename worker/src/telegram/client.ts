import { readBodyLimited } from "../services/webpage";
import { maskBotToken, splitMessage } from "./formatting";
import type { InlineKeyboardMarkup } from "./keyboards";

export class TelegramFileTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class TelegramClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export interface TelegramSender {
  sendMessageSafe(chatId: number, text: string, replyMarkup?: InlineKeyboardMarkup): Promise<void>;
  sendPhoto(chatId: number, pngBytes: Uint8Array, caption?: string): Promise<void>;
  sendChatAction(chatId: number, action?: "typing"): Promise<void>;
  editMessageText?(chatId: number, messageId: number, text: string, replyMarkup?: InlineKeyboardMarkup): Promise<void>;
  editMessageReplyMarkup?(chatId: number, messageId: number, replyMarkup: InlineKeyboardMarkup): Promise<void>;
  answerCallbackQuery?(callbackQueryId: string, text?: string): Promise<void>;
}

interface GetFileResponse {
  ok?: boolean;
  result?: { file_path?: string; file_size?: number };
}

function formatByteLimit(maxBytes: number): string {
  return maxBytes < 1024 * 1024
    ? `${Math.max(1, Math.round(maxBytes / 1024))} КБ`
    : `${Math.round(maxBytes / (1024 * 1024))} МБ`;
}

function isSafeFilePath(filePath: string): boolean {
  return Boolean(filePath) && !filePath.includes("..") && !/[\\?#%\x00-\x1f]/.test(filePath);
}

/** Thin Telegram Bot HTTP client with chunking, photo upload, Markdown fallback, and token masking. */
export class TelegramClient implements TelegramSender {
  constructor(
    private readonly botToken: string,
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private logApiError(event: string, err: unknown, extra?: Record<string, unknown>): void {
    const raw = err instanceof Error ? `${err.name}:${err.message}` : "FetchError";
    console.error(JSON.stringify({ event, ...extra, detail: maskBotToken(raw).slice(0, 160) }));
  }

  private async postMethod(method: string, body: Record<string, unknown> | FormData, timeoutMs: number): Promise<Response> {
    const doFetch = this.fetchFn;
    const isForm = body instanceof FormData;
    try {
      return await doFetch(`https://api.telegram.org/bot${this.botToken}/${method}`, {
        method: "POST",
        headers: isForm ? undefined : { "Content-Type": "application/json" },
        body: isForm ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      this.logApiError("telegram_api_error", err, { method });
      throw new TelegramClientError(`Telegram ${method} request failed`);
    }
  }

  private async handlePostResponse(method: string, resp: Response, useMarkdown: boolean): Promise<boolean> {
    if (resp.status === 200) {
      await resp.body?.cancel().catch(() => {});
      return true;
    }
    if (resp.status === 400) {
      const errBody = await resp.text().catch(() => "");
      const lower = errBody.toLowerCase();
      if (lower.includes("message is not modified")) return true;
      if (useMarkdown && lower.includes("parse")) return false;
      console.error(JSON.stringify({ event: "telegram_api_error", method, status: 400 }));
      throw new TelegramClientError(`Telegram ${method} rejected (400)`);
    }
    await resp.body?.cancel().catch(() => {});
    console.error(JSON.stringify({ event: "telegram_api_error", method, status: resp.status }));
    throw new TelegramClientError(`Telegram ${method} failed (${resp.status})`);
  }

  private async sendChunk(
    chatId: number,
    chunk: string,
    useMarkdown: boolean,
    replyMarkup?: InlineKeyboardMarkup,
  ): Promise<boolean> {
    const payload: Record<string, unknown> = { chat_id: chatId, text: chunk };
    if (useMarkdown) payload.parse_mode = "Markdown";
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return this.handlePostResponse("sendMessage", await this.postMethod("sendMessage", payload, 8_000), useMarkdown);
  }

  private async editChunk(
    chatId: number,
    messageId: number,
    text: string,
    useMarkdown: boolean,
    replyMarkup?: InlineKeyboardMarkup,
  ): Promise<boolean> {
    const payload: Record<string, unknown> = { chat_id: chatId, message_id: messageId, text };
    if (useMarkdown) payload.parse_mode = "Markdown";
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return this.handlePostResponse("editMessageText", await this.postMethod("editMessageText", payload, 8_000), useMarkdown);
  }

  private async postPhoto(chatId: number, pngBytes: Uint8Array, caption: string, useMarkdown: boolean): Promise<boolean> {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("photo", new Blob([new Uint8Array(pngBytes)], { type: "image/png" }), "diagram.png");
    if (caption) form.append("caption", caption);
    if (useMarkdown && caption) form.append("parse_mode", "Markdown");
    return this.handlePostResponse("sendPhoto", await this.postMethod("sendPhoto", form, 10_000), useMarkdown);
  }

  async sendMessageSafe(chatId: number, text: string, replyMarkup?: InlineKeyboardMarkup): Promise<void> {
    const chunks = splitMessage(text).filter((c) => c.trim().length > 0);
    for (let i = 0; i < chunks.length; i += 1) {
      const markup = i === chunks.length - 1 ? replyMarkup : undefined;
      const sent = await this.sendChunk(chatId, chunks[i]!, true, markup);
      if (!sent) await this.sendChunk(chatId, chunks[i]!, false, markup);
    }
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: InlineKeyboardMarkup,
  ): Promise<void> {
    const first = splitMessage(text).find((c) => c.trim().length > 0) ?? text;
    const sent = await this.editChunk(chatId, messageId, first, true, replyMarkup);
    if (!sent) await this.editChunk(chatId, messageId, first, false, replyMarkup);
  }

  async editMessageReplyMarkup(chatId: number, messageId: number, replyMarkup: InlineKeyboardMarkup): Promise<void> {
    await this.handlePostResponse(
      "editMessageReplyMarkup",
      await this.postMethod("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: replyMarkup }, 8_000),
      false,
    );
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    try {
      const payload: Record<string, unknown> = { callback_query_id: callbackQueryId };
      if (text) payload.text = text.slice(0, 180);
      const resp = await this.postMethod("answerCallbackQuery", payload, 4_000);
      await resp.body?.cancel().catch(() => {});
    } catch {
      // Best-effort spinner clear.
    }
  }

  async sendPhoto(chatId: number, pngBytes: Uint8Array, caption = ""): Promise<void> {
    const boundedCaption = caption.trim().slice(0, 1000);
    const sent = await this.postPhoto(chatId, pngBytes, boundedCaption, true);
    if (!sent) await this.postPhoto(chatId, pngBytes, boundedCaption, false);
  }

  async sendChatAction(chatId: number, action: "typing" = "typing"): Promise<void> {
    try {
      const resp = await this.postMethod("sendChatAction", { chat_id: chatId, action }, 4_000);
      await resp.body?.cancel().catch(() => {});
    } catch {
      // Typing indicator is best-effort and must never fail message handling.
    }
  }

  async downloadFileLimited(
    fileId: string,
    declaredSize: number | undefined,
    maxBytes: number,
  ): Promise<Uint8Array> {
    const limitLabel = formatByteLimit(maxBytes);
    if (declaredSize !== undefined && declaredSize > maxBytes) {
      throw new TelegramFileTooLargeError(`Файл превышает лимит ${limitLabel}.`);
    }

    const metaResp = await this.postMethod("getFile", { file_id: fileId }, 6_000);
    if (metaResp.status !== 200) {
      await metaResp.body?.cancel().catch(() => {});
      throw new TelegramClientError(`Telegram getFile failed (${metaResp.status})`);
    }
    let meta: GetFileResponse | null = null;
    try {
      meta = (await metaResp.json()) as GetFileResponse | null;
    } catch (err) {
      this.logApiError("telegram_getfile_json_error", err);
      throw new TelegramClientError("Telegram getFile returned invalid JSON");
    }
    const rawPath = meta?.ok && typeof meta.result?.file_path === "string" ? meta.result.file_path.replace(/^\/+/, "") : "";
    if (!isSafeFilePath(rawPath)) {
      throw new TelegramClientError("Telegram getFile returned invalid file_path");
    }
    if (typeof meta?.result?.file_size === "number" && meta.result.file_size > maxBytes) {
      throw new TelegramFileTooLargeError(`Файл превышает лимит ${limitLabel}.`);
    }

    let fileResp: Response;
    const doFetch = this.fetchFn;
    try {
      fileResp = await doFetch(`https://api.telegram.org/file/bot${this.botToken}/${rawPath}`, {
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      this.logApiError("telegram_file_error", err);
      throw new TelegramClientError("Telegram file download failed");
    }

    if (fileResp.status !== 200) {
      await fileResp.body?.cancel().catch(() => {});
      throw new TelegramClientError(`Telegram file download HTTP ${fileResp.status}`);
    }
    const contentLen = Number(fileResp.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      await fileResp.body?.cancel().catch(() => {});
      throw new TelegramFileTooLargeError(`Файл превышает лимит ${limitLabel}.`);
    }

    let bytes: Uint8Array;
    try {
      bytes = await readBodyLimited(fileResp.body, maxBytes + 1);
    } catch (err) {
      this.logApiError("telegram_stream_error", err);
      throw new TelegramClientError("Telegram file stream failed");
    }
    if (bytes.byteLength > maxBytes) {
      throw new TelegramFileTooLargeError(`Файл превышает лимит ${limitLabel}.`);
    }
    return bytes;
  }
}
