export type ProviderName = "openrouter" | "groq" | "cf" | "gemini";
export type TaskProfile = "fast" | "code" | "deep" | "long";

export type ContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } };

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface SerializedToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

export interface ChatMessagePayload {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | readonly ContentPart[];
  readonly tool_calls?: readonly SerializedToolCall[];
  readonly tool_call_id?: string;
}

export interface ToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface LLMResponse {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly provider: ProviderName;
  readonly model: string;
}

export interface ChatRequestOptions {
  readonly messages: readonly ChatMessagePayload[];
  readonly modelOverride?: string | null;
  readonly tools?: readonly ToolDefinition[];
  readonly imageDataUrl?: string | null;
  readonly disableThinking?: boolean;
  readonly deepThink?: boolean;
  readonly preferFast?: boolean;
  readonly taskProfile?: TaskProfile;
  readonly allowOpenrouterFallback?: boolean;
  readonly deadlineMs?: number;
  readonly hopTimeoutMs?: number;
}

export interface LLMRouter {
  chat(options: ChatRequestOptions): Promise<LLMResponse>;
  transcribe(audioBytes: Uint8Array, filename: string, mimeType: string, deadlineMs?: number): Promise<string>;
}

export class LLMError extends Error {
  constructor(message: string) { super(message); this.name = new.target.name; }
}
export class LLMConfigurationError extends LLMError {}
export class LLMUnavailableError extends LLMError {}
