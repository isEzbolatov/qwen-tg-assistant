import { env } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { loadAppConfig, type RuntimeEnv } from "../src/config/env";
import { classifyTaskProfile, resolveRoute } from "../src/llm/providers";
import { renderMermaidToPng, sanitizeMermaidCode, DiagramRenderError, MAX_DIAGRAM_BYTES } from "../src/services/diagrams";
import { DocumentParseError, extractDocumentText, type ToMarkdownRunner } from "../src/services/files";
import type { AssistantService } from "../src/services/assistant";
import type { MemoryService } from "../src/services/memory";
import type { SchedulerService } from "../src/services/scheduler";
import { TelegramClient } from "../src/telegram/client";
import { handleAuthorizedMessage, MAX_PHOTO_BYTES, MAX_VOICE_BYTES } from "../src/telegram/chatHandlers";

function makeCfg(overrides: Partial<RuntimeEnv> = {}) {
  return loadAppConfig({
    ...env,
    TELEGRAM_BOT_TOKEN: "123456:SECRET_TOKEN",
    WEBHOOK_SECRET: "sec",
    ALLOWED_USER_IDS: "1001",
    GROQ_API_KEY: "gsk_1",
    OPENROUTER_API_KEY: "or_1",
    GEMINI_API_KEY: "gem_1",
    ...overrides,
  });
}

describe("Stage 02: auto-routing, GLM 5.3, all file formats, diagrams, and media routing", () => {
  it("classifies tasks deterministically and resolves auto/smart, long-Groq fallback, preferFast, and glm", () => {
    expect(classifyTaskProfile("Привет, как дела?")).toBe("fast");
    expect(classifyTaskProfile("Нарисуй блок-схему деплоя или найди баг в TS")).toBe("code");
    expect(classifyTaskProfile("Сравни три стратегии роста")).toBe("deep");
    expect(classifyTaskProfile("Короткий вопрос", true)).toBe("deep");
    expect(classifyTaskProfile("а".repeat(2500))).toBe("long");

    const cfg = makeCfg();
    expect(resolveRoute(cfg, true, { modelOverride: "auto", isVision: false, preferFast: false, taskProfile: "fast", allowOpenrouter: true })[0])
      .toMatchObject({ provider: "groq", model: "openai/gpt-oss-120b" });
    expect(resolveRoute(cfg, true, { modelOverride: "auto", isVision: false, preferFast: false, taskProfile: "code", allowOpenrouter: true })[0])
      .toMatchObject({ provider: "groq", model: "qwen/qwen3.8-27b" });
    expect(resolveRoute(cfg, true, { isVision: false, preferFast: false, taskProfile: "deep", allowOpenrouter: true }).slice(0, 2).map((t) => t.model))
      .toEqual(["nvidia/nemotron-3-ultra-550b-a55b:free", "z-ai/glm-5.3:free"]);
    expect(resolveRoute(cfg, true, { isVision: false, preferFast: true, taskProfile: "deep", allowOpenrouter: true })[0])
      .toMatchObject({ provider: "groq", model: "openai/gpt-oss-120b" });
    expect(resolveRoute(cfg, true, { isVision: false, preferFast: false, taskProfile: "long", allowOpenrouter: true })[0])
      .toMatchObject({ provider: "gemini", model: "gemini-flash-latest" });

    const groqOnly = makeCfg({ OPENROUTER_API_KEY: "", GEMINI_API_KEY: "" });
    expect(resolveRoute(groqOnly, false, { isVision: false, preferFast: false, taskProfile: "long", allowOpenrouter: false })[0])
      .toMatchObject({ provider: "groq", model: "openai/gpt-oss-120b" });

    expect(resolveRoute(cfg, true, { modelOverride: "glm", isVision: false, preferFast: false, allowOpenrouter: true })[0])
      .toMatchObject({ provider: "openrouter", model: "z-ai/glm-5.3:free" });

    const autoVision = resolveRoute(cfg, true, { modelOverride: "auto", isVision: true, preferFast: false, allowOpenrouter: true });
    expect(autoVision[0]).toMatchObject({ provider: "cf", model: "@cf/qwen/qwen3.8-27b" });
    expect(autoVision.some((t) => t.model === "auto")).toBe(false);
  });

  it("extracts Office/SVG via toMarkdown, keeps CSV/HTML/code local UTF-8, and blocks .env.xml/.exe early", async () => {
    const enc = new TextEncoder();
    const seenMimes: string[] = [];
    const mockAi: ToMarkdownRunner = {
      async toMarkdown(files) {
        seenMimes.push(files[0]!.blob.type);
        return [{ id: "1", name: files[0]!.name, mimeType: files[0]!.blob.type, format: "markdown", tokens: 5, data: "Таблица данных" }];
      },
    };

    for (const name of ["report.docx", "sheet.xlsx", "notes.odt", "schema.svg"]) {
      const out = await extractDocumentText(mockAi, name, "", enc.encode("stub"));
      expect(out).toContain("Таблица данных");
    }
    expect(seenMimes).toEqual([
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.oasis.opendocument.text",
      "image/svg+xml",
    ]);

    const spyAi: ToMarkdownRunner = { toMarkdown: vi.fn<ToMarkdownRunner["toMarkdown"]>() };
    const csvOut = await extractDocumentText(spyAi, "data.csv", "application/vnd.ms-excel", enc.encode("a,b\n1,2"));
    const htmlOut = await extractDocumentText(spyAi, "page.html", "", enc.encode("<h1>Привет</h1>"));
    const goOut = await extractDocumentText(spyAi, "main.go", "", enc.encode("package main"));
    expect(csvOut).toContain("1,2");
    expect(htmlOut).toContain("<h1>Привет</h1>");
    expect(goOut).toContain("package main");
    expect(spyAi.toMarkdown).not.toHaveBeenCalled();

    await expect(extractDocumentText(spyAi, ".env.xml", "application/xml", enc.encode("SECRET=1"))).rejects.toThrow(DocumentParseError);
    await expect(extractDocumentText(spyAi, "prod.env", "application/pdf", enc.encode("SECRET=1"))).rejects.toThrow(DocumentParseError);
    await expect(extractDocumentText(spyAi, "run.exe", "", enc.encode("MZ"))).rejects.toThrow(DocumentParseError);
    expect(spyAi.toMarkdown).not.toHaveBeenCalled();
  });

  it("sanitizes Mermaid and renders PNG via Kroki with mermaid.ink Cyrillic fallback and size/type guards", async () => {
    expect(() => sanitizeMermaidCode("%% комментарий\nflowchart TD\n  A[Старт] --> B[Финиш]")).not.toThrow();
    for (const bad of ["", "%%{init: {}}%%\nflowchart TD\nA-->B", "flowchart TD\nclick A \"https://evil\"", "flowchart TD\nA[<script>1</script>]", "sequenceDiagram\nA-->B: onclick=alert(1)", "notAChart\nA-->B"]) {
      expect(() => sanitizeMermaidCode(bad)).toThrow(DiagramRenderError);
    }

    const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const urls: string[] = [];
    const fallbackFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      urls.push(url);
      if (url.includes("kroki.io")) return new Response("busy", { status: 503 });
      return new Response(validPng, { status: 200 });
    };
    const png = await renderMermaidToPng("```mermaid\nflowchart TD\n  A[Привет] --> B[Мир]\n```", 2_000, fallbackFetch);
    expect(png).toEqual(validPng);
    expect(urls[0]).toBe("https://kroki.io/mermaid/png");
    expect(urls[1]).toContain(Buffer.from("flowchart TD\n  A[Привет] --> B[Мир]", "utf8").toString("base64url"));

    await expect(renderMermaidToPng("flowchart TD\nA-->B", 1_000, async () => new Response("not-png", { status: 200 }))).rejects.toThrow(DiagramRenderError);
    await expect(renderMermaidToPng("flowchart TD\nA-->B", 1_000, async () => new Response(new Uint8Array(MAX_DIAGRAM_BYTES + 1), { status: 200 }))).rejects.toThrow(DiagramRenderError);
    await expect(renderMermaidToPng("flowchart TD\nA-->B", 400, () => new Promise(() => {}))).rejects.toThrow(DiagramRenderError);
  });

  it("sends Telegram photo with caption truncation/parse fallback and routes video_note, audio, and photo docs", async () => {
    const parseModes: Array<string | null> = [];
    const client = new TelegramClient("123456:SECRET_TOKEN", async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/sendPhoto")) {
        const form = init?.body as FormData;
        const mode = form.get("parse_mode");
        parseModes.push(typeof mode === "string" ? mode : null);
        expect(String(form.get("caption"))).toHaveLength(1000);
        if (parseModes.length === 1) return new Response("can't parse entities", { status: 400 });
        return Response.json({ ok: true });
      }
      throw new Error("https://api.telegram.org/bot123456:SECRET_TOKEN/sendMessage failed");
    });

    await client.sendPhoto(101, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "x".repeat(1200));
    expect(parseModes).toEqual(["Markdown", null]);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(client.sendMessageSafe(101, "hi")).rejects.toThrow("Telegram sendMessage request failed");
    expect(errSpy.mock.calls.flat().join(" ")).not.toContain("123456:SECRET_TOKEN");
    errSpy.mockRestore();

    const downloads: number[] = [];
    const calls: string[] = [];
    const mockDeps = {
      telegram: {
        sendChatAction: vi.fn(async () => {}),
        sendMessageSafe: vi.fn(async () => {}),
        sendPhoto: vi.fn(async () => {}),
        downloadFileLimited: vi.fn(async (_id: string, _size: number | undefined, maxBytes: number) => {
          downloads.push(maxBytes);
          return new Uint8Array([1, 2, 3]);
        }),
      } as unknown as TelegramClient,
      assistant: {
        replyVoice: vi.fn(async (_uid: number, _b: Uint8Array, mime: string) => {
          calls.push(`voice:${mime}`);
          return { reply: "ok" };
        }),
        replyPhoto: vi.fn(async (_uid: number, _b: Uint8Array, mime: string) => {
          calls.push(`photo:${mime}`);
          return { reply: "ok" };
        }),
      } as unknown as AssistantService,
      memory: {} as MemoryService,
      scheduler: {} as SchedulerService,
    };

    await handleAuthorizedMessage({ chat: { id: 101, type: "private" }, video_note: { file_id: "vn1", file_size: 100 } }, 101, mockDeps, Date.now() + 10_000);
    await handleAuthorizedMessage({ chat: { id: 101, type: "private" }, document: { file_id: "a1", file_name: "track.mp3", file_size: 6_000_000 } }, 101, mockDeps, Date.now() + 10_000);
    await handleAuthorizedMessage({ chat: { id: 101, type: "private" }, document: { file_id: "p1", file_name: "scan.png", mime_type: "image/png", file_size: 1000 } }, 101, mockDeps, Date.now() + 10_000);

    expect(downloads).toEqual([MAX_VOICE_BYTES, MAX_VOICE_BYTES, MAX_PHOTO_BYTES]);
    expect(calls).toEqual(["voice:video/mp4", "voice:audio/mpeg", "photo:image/png"]);
  });
});
