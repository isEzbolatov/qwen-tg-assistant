import { Buffer } from "node:buffer";
import { readBodyLimited } from "./webpage";

export const MAX_DIAGRAM_BYTES = 4 * 1024 * 1024;
const MAX_MERMAID_CHARS = 4_000;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47] as const;

const FENCE_RE = /^```(?:mermaid)?\s*\r?\n([\s\S]*?)\r?\n```$/i;
const HEADER_RE = /^(?:flowchart|graph|sequenceDiagram|mindmap|timeline|gantt|stateDiagram-v2|stateDiagram|erDiagram|classDiagram|pie)(?:\s|$)/i;
const HTML_TAG_RE = /<[a-z/!]/i;
const EVENT_HANDLER_RE = /\bon[a-z]+\s*=/i;
const UNSAFE_URI_RE = /\b(?:javascript|data|vbscript)\s*:/i;
const CLICK_DIRECTIVE_RE = /\bclick\b/i;

export interface DiagramAttachment {
  readonly pngBytes: Uint8Array;
  readonly caption: string;
}

export class DiagramRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

function isPngBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= PNG_MAGIC.length && PNG_MAGIC.every((b, idx) => bytes[idx] === b);
}

export function sanitizeMermaidCode(raw: string): string {
  let cleaned = raw.trim();
  const fenced = FENCE_RE.exec(cleaned);
  if (fenced?.[1]) cleaned = fenced[1].trim();
  if (!cleaned) throw new DiagramRenderError("Код диаграммы пустой.");
  if (cleaned.length > MAX_MERMAID_CHARS) {
    throw new DiagramRenderError(`Код диаграммы слишком длинный (максимум ${MAX_MERMAID_CHARS} символов).`);
  }
  if (
    cleaned.includes("%%{") ||
    HTML_TAG_RE.test(cleaned) ||
    EVENT_HANDLER_RE.test(cleaned) ||
    UNSAFE_URI_RE.test(cleaned) ||
    CLICK_DIRECTIVE_RE.test(cleaned)
  ) {
    throw new DiagramRenderError("Код диаграммы содержит запрещённые директивы или HTML/скрипты.");
  }

  let firstHeader = "";
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("%%")) continue;
    firstHeader = trimmed;
    break;
  }
  if (!HEADER_RE.test(firstHeader)) {
    throw new DiagramRenderError("Неподдерживаемый тип диаграммы Mermaid.");
  }
  return cleaned;
}

async function fetchPngCandidate(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Uint8Array> {
  const ms = Math.max(200, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resp: Response;
  try {
    resp = await Promise.race([
      doFetch(url, { ...init, signal: AbortSignal.timeout(ms) }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DiagramRenderError("Таймаут рендера схемы.")), ms + 25);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (resp.status !== 200) {
    await resp.body?.cancel().catch(() => {});
    throw new DiagramRenderError(`Сервис схем вернул HTTP ${resp.status}.`);
  }
  const bytes = await readBodyLimited(resp.body, MAX_DIAGRAM_BYTES + 1);
  if (bytes.byteLength > MAX_DIAGRAM_BYTES) {
    throw new DiagramRenderError("Схема превышает лимит 4 МБ.");
  }
  if (!isPngBytes(bytes)) {
    throw new DiagramRenderError("Сервис схем вернул некорректный PNG.");
  }
  return bytes;
}

/** Renders sanitized Mermaid syntax into PNG bytes using Kroki with mermaid.ink UTF-8 base64url fallback. */
export async function renderMermaidToPng(
  code: string,
  timeoutMs = 10_000,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): Promise<Uint8Array> {
  const cleaned = sanitizeMermaidCode(code);
  const doFetch = fetchFn;
  const deadline = Date.now() + Math.max(400, timeoutMs);
  const firstBudget = Math.min(Math.ceil(Math.max(400, timeoutMs) * 0.6), Math.max(200, deadline - Date.now()));

  try {
    return await fetchPngCandidate(
      doFetch,
      "https://kroki.io/mermaid/png",
      {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8", Accept: "image/png" },
        body: cleaned,
      },
      firstBudget,
    );
  } catch (err) {
    const remaining = deadline - Date.now();
    if (remaining < 200) {
      throw err instanceof DiagramRenderError ? err : new DiagramRenderError("Не удалось отрисовать схему вовремя.");
    }
    const encoded = Buffer.from(cleaned, "utf8").toString("base64url");
    try {
      return await fetchPngCandidate(
        doFetch,
        `https://mermaid.ink/img/${encoded}?type=png&bgColor=white`,
        { method: "GET", headers: { Accept: "image/png" } },
        remaining,
      );
    } catch (fallbackErr) {
      if (fallbackErr instanceof DiagramRenderError) throw fallbackErr;
      throw new DiagramRenderError("Не удалось отрисовать PNG-схему.");
    }
  }
}
