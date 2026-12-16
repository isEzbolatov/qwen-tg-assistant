import { AssistantError, type AssistantResult, type AssistantService, VoiceUnavailableError } from "../services/assistant";
import type { MemoryService } from "../services/memory";
import type { SchedulerService } from "../services/scheduler";
import {
  TelegramClientError,
  TelegramFileTooLargeError,
  type TelegramClient,
} from "./client";
import { dispatchCommand } from "./commands";

export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_DOC_BYTES = 5 * 1024 * 1024;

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
  readonly photo?: readonly TelegramPhotoSize[];
  readonly document?: TelegramDocument;
}

export interface TelegramUpdate {
  readonly update_id?: number;
  readonly message?: TelegramMessage;
}

export interface ChatHandlerDeps {
  readonly telegram: TelegramClient;
  readonly assistant: AssistantService;
  readonly memory: MemoryService;
  readonly scheduler: SchedulerService;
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
  deps: ChatHandlerDeps,
  action: () => Promise<AssistantResult>,
): Promise<Promise<void> | undefined> {
  await deps.telegram.sendChatAction(chatId, "typing");
  const result = await action();
  await deps.telegram.sendMessageSafe(chatId, result.reply);
  return result.backgroundTask;
}

/** Routes an authorized private Telegram message (commands, voice, photo, document, text) within deadlineMs. */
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

    const audio = message.voice ?? message.audio;
    if (audio?.file_id) {
      return await runReply(chatId, deps, async () => {
        const bytes = await deps.telegram.downloadFileLimited(audio.file_id, audio.file_size, MAX_VOICE_BYTES);
        return deps.assistant.replyVoice(userId, bytes, audio.mime_type ?? "audio/ogg", deadlineMs);
      });
    }

    if (message.photo && message.photo.length > 0) {
      const variant = pickPhotoVariant(message.photo);
      if (variant.file_id) {
        return await runReply(chatId, deps, async () => {
          const bytes = await deps.telegram.downloadFileLimited(variant.file_id, variant.file_size, MAX_PHOTO_BYTES);
          return deps.assistant.replyPhoto(userId, bytes, "image/jpeg", message.caption ?? "", deadlineMs);
        });
      }
    }

    if (message.document?.file_id) {
      const doc = message.document;
      return await runReply(chatId, deps, async () => {
        const bytes = await deps.telegram.downloadFileLimited(doc.file_id, doc.file_size, MAX_DOC_BYTES);
        return deps.assistant.replyDocument(
          userId,
          doc.file_name ?? "document",
          doc.mime_type,
          bytes,
          message.caption ?? "",
          deadlineMs,
        );
      });
    }

    const text = message.text?.trim();
    if (text) {
      return await runReply(chatId, deps, () => deps.assistant.replyText(userId, text, deadlineMs));
    }

    await deps.telegram.sendMessageSafe(
      chatId,
      "Я понимаю текстовые сообщения, голосовые, фото и текстовые/PDF-документы.",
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
      await deps.telegram
        .sendMessageSafe(chatId, "Ошибка при обмене данными с Telegram. Попробуй позже.")
        .catch(() => {});
      return undefined;
    }
    console.error(JSON.stringify({ event: "chat_handler_error", detail: err instanceof Error ? err.name : "Error" }));
    await deps.telegram
      .sendMessageSafe(chatId, "Не удалось обработать сообщение. Попробуй позже.")
      .catch(() => {});
    return undefined;
  }
}
