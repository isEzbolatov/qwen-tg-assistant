import { AssistantError, type AssistantResult, type AssistantService, VoiceUnavailableError } from "../services/assistant";
import type { MemoryService } from "../services/memory";
import type { SchedulerService } from "../services/scheduler";
import type { Storage } from "../storage/models";
import type { TelegramCallbackQuery } from "./callbackHandlers";
import { TelegramClientError, TelegramFileTooLargeError, type TelegramClient } from "./client";
import { dispatchCommand } from "./commands";
import { buildPlanCardForUser, sendAssistantResult } from "./schedulerCommands";

export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_DOC_BYTES = 5 * 1024 * 1024;

const AUDIO_MIME_BY_EXT = new Map<string, string>([
  [".mp3", "audio/mpeg"],
  [".ogg", "audio/ogg"],
  [".m4a", "audio/mp4"],
  [".wav", "audio/wav"],
  [".webm", "audio/webm"],
]);
const IMAGE_MIME_BY_EXT = new Map<string, string>([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

export interface TelegramPhotoSize {
  readonly file_id: string;
  readonly file_size?: number;
}

export interface TelegramVoice {
  readonly file_id: string;
  readonly file_size?: number;
  readonly mime_type?: string;
}

export interface TelegramDocument {
  readonly file_id: string;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

export interface TelegramMessage {
  readonly message_id?: number;
  readonly chat?: { readonly id?: number; readonly type?: string };
  readonly from?: { readonly id?: number };
  readonly text?: string;
  readonly caption?: string;
  readonly voice?: TelegramVoice;
  readonly audio?: TelegramVoice;
  readonly video_note?: TelegramVoice;
  readonly photo?: readonly TelegramPhotoSize[];
  readonly document?: TelegramDocument;
}

export interface TelegramUpdate {
  readonly update_id?: number;
  readonly message?: TelegramMessage;
  readonly callback_query?: TelegramCallbackQuery;
}

export interface ChatHandlerDeps {
  readonly telegram: TelegramClient;
  readonly assistant: AssistantService;
  readonly memory: MemoryService;
  readonly scheduler: SchedulerService;
  readonly storage?: Storage;
  readonly appBaseUrl?: string;
}

function getDocExt(fileName: string): string {
  const base = fileName.trim().split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

function pickPhotoVariant(photos: readonly TelegramPhotoSize[]): TelegramPhotoSize {
  let acceptable: TelegramPhotoSize | undefined;
  let maxSize = -1;
  let smallest = photos[0]!;
  for (const variant of photos) {
    const size = variant.file_size ?? 0;
    if (size < (smallest.file_size ?? Number.POSITIVE_INFINITY)) smallest = variant;
    if (size <= MAX_PHOTO_BYTES && size >= maxSize) {
      maxSize = size;
      acceptable = variant;
    }
  }
  return acceptable ?? smallest;
}

async function runReply(
  chatId: number,
  userId: number,
  deps: ChatHandlerDeps,
  action: () => Promise<AssistantResult>,
): Promise<Promise<void> | undefined> {
  await deps.telegram.sendChatAction(chatId, "typing");
  const result = await action();
  const markup = result.tasksTouched ? await buildPlanCardForUser(userId, deps) : undefined;
  await sendAssistantResult(deps.telegram, chatId, result, markup);
  return result.backgroundTask;
}

/** Routes an authorized private Telegram message (commands, voice, video_note, photo, document, text). */
export async function handleAuthorizedMessage(
  message: TelegramMessage,
  userId: number,
  deps: ChatHandlerDeps,
  deadlineMs: number,
): Promise<Promise<void> | undefined> {
  const chatId = typeof message.chat?.id === "number" ? message.chat.id : userId;

  try {
    if (message.text) {
      const cmdResult = await dispatchCommand(chatId, userId, message.text, deps, deadlineMs);
      if (cmdResult.handled) return cmdResult.backgroundTask;
    }

    const audioMedia = message.voice ?? message.audio;
    const spoken = audioMedia ?? message.video_note;
    if (spoken?.file_id) {
      const fallbackMime = audioMedia ? "audio/ogg" : "video/mp4";
      return await runReply(chatId, userId, deps, async () => {
        const bytes = await deps.telegram.downloadFileLimited(spoken.file_id, spoken.file_size, MAX_VOICE_BYTES);
        return deps.assistant.replyVoice(userId, bytes, spoken.mime_type ?? fallbackMime, deadlineMs);
      });
    }

    if (message.photo && message.photo.length > 0) {
      const variant = pickPhotoVariant(message.photo);
      if (variant.file_id) {
        return await runReply(chatId, userId, deps, async () => {
          const bytes = await deps.telegram.downloadFileLimited(variant.file_id, variant.file_size, MAX_PHOTO_BYTES);
          return deps.assistant.replyPhoto(userId, bytes, "image/jpeg", message.caption ?? "", deadlineMs);
        });
      }
    }

    if (message.document?.file_id) {
      const doc = message.document;
      const mime = (doc.mime_type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      const ext = getDocExt(doc.file_name ?? "");

      if (mime.startsWith("audio/") || AUDIO_MIME_BY_EXT.has(ext)) {
        const resolvedMime = mime.startsWith("audio/") ? mime : (AUDIO_MIME_BY_EXT.get(ext) ?? "audio/ogg");
        return await runReply(chatId, userId, deps, async () => {
          const bytes = await deps.telegram.downloadFileLimited(doc.file_id, doc.file_size, MAX_VOICE_BYTES);
          return deps.assistant.replyVoice(userId, bytes, resolvedMime, deadlineMs);
        });
      }

      if ((mime.startsWith("image/") && mime !== "image/svg+xml" && mime !== "image/bmp") || IMAGE_MIME_BY_EXT.has(ext)) {
        const resolvedMime = mime.startsWith("image/") ? mime : (IMAGE_MIME_BY_EXT.get(ext) ?? "image/jpeg");
        return await runReply(chatId, userId, deps, async () => {
          const bytes = await deps.telegram.downloadFileLimited(doc.file_id, doc.file_size, MAX_PHOTO_BYTES);
          return deps.assistant.replyPhoto(userId, bytes, resolvedMime, message.caption ?? "", deadlineMs);
        });
      }

      return await runReply(chatId, userId, deps, async () => {
        const bytes = await deps.telegram.downloadFileLimited(doc.file_id, doc.file_size, MAX_DOC_BYTES);
        return deps.assistant.replyDocument(
          userId, doc.file_name ?? "document", doc.mime_type, bytes, message.caption ?? "", deadlineMs,
        );
      });
    }

    const text = message.text?.trim();
    if (text) {
      return await runReply(chatId, userId, deps, () => deps.assistant.replyText(userId, text, deadlineMs));
    }

    await deps.telegram.sendMessageSafe(
      chatId,
      "Я понимаю текстовые сообщения, голосовые, видеокружочки, фото и любые поддерживаемые документы.",
    );
    return undefined;
  } catch (err) {
    if (
      err instanceof TelegramFileTooLargeError ||
      err instanceof VoiceUnavailableError ||
      err instanceof AssistantError
    ) {
      await deps.telegram.sendMessageSafe(chatId, err.message).catch(() => {});
      return undefined;
    }
    if (err instanceof TelegramClientError) {
      await deps.telegram.sendMessageSafe(chatId, "Ошибка при обмене данными с Telegram. Попробуй позже.").catch(() => {});
      return undefined;
    }
    console.error(JSON.stringify({ event: "chat_handler_error", detail: err instanceof Error ? err.name : "Error" }));
    await deps.telegram.sendMessageSafe(chatId, "Не удалось обработать сообщение. Попробуй позже.").catch(() => {});
    return undefined;
  }
}
