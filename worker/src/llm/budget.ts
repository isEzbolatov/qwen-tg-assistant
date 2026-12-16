import type { ChatMessagePayload, ToolDefinition } from "./types";

export const VISION_IMAGE_TOKENS = 1200;

export function estimateTextTokens(text: string): number {
  return text ? Math.ceil(text.length / 2.2) : 0;
}

export function estimateMessageTokens(msg: ChatMessagePayload): number {
  let tokens = 4;
  if (typeof msg.content === "string") {
    tokens += estimateTextTokens(msg.content);
  } else {
    for (const part of msg.content) {
      tokens += part.type === "image_url" ? VISION_IMAGE_TOKENS : estimateTextTokens(part.text);
    }
  }
  if (msg.tool_calls && msg.tool_calls.length > 0) {
    tokens += estimateTextTokens(JSON.stringify(msg.tool_calls));
  }
  return tokens;
}

export function estimateToolsTokens(tools?: readonly ToolDefinition[]): number {
  return tools && tools.length > 0 ? estimateTextTokens(JSON.stringify(tools)) : 0;
}

function groupHistoryTurns(history: readonly ChatMessagePayload[]): ChatMessagePayload[][] {
  const groups: ChatMessagePayload[][] = [];
  let i = 0;
  while (i < history.length) {
    const msg = history[i];
    if (!msg) break;
    if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
      const group: ChatMessagePayload[] = [msg];
      let j = i + 1;
      while (j < history.length && history[j]?.role === "tool") {
        const toolMsg = history[j];
        if (toolMsg) group.push(toolMsg);
        j += 1;
      }
      groups.push(group);
      i = j;
      continue;
    }
    if (msg.role === "tool") {
      i += 1;
      continue;
    }
    groups.push([msg]);
    i += 1;
  }
  return groups;
}

export function fitMessagesToBudget(
  messages: readonly ChatMessagePayload[],
  maxInputTokens: number,
  tools?: readonly ToolDefinition[],
): { readonly messages: ChatMessagePayload[]; readonly fits: boolean } {
  const available = maxInputTokens - estimateToolsTokens(tools);
  const systemMsgs: ChatMessagePayload[] = [];
  let firstNonSystem = 0;
  while (firstNonSystem < messages.length && messages[firstNonSystem]?.role === "system") {
    const sys = messages[firstNonSystem];
    if (sys) systemMsgs.push(sys);
    firstNonSystem += 1;
  }

  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= firstNonSystem; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  const splitAt = lastUserIndex >= firstNonSystem ? lastUserIndex : messages.length;
  const tail = messages.slice(splitAt);
  const middle = messages.slice(firstNonSystem, splitAt);

  let fixedTokens = 0;
  for (const m of systemMsgs) fixedTokens += estimateMessageTokens(m);
  for (const m of tail) fixedTokens += estimateMessageTokens(m);
  if (fixedTokens > available) {
    return { messages: [...systemMsgs, ...tail], fits: false };
  }

  const groups = groupHistoryTurns(middle);
  const keptRev: ChatMessagePayload[][] = [];
  let used = fixedTokens;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const grp = groups[i];
    if (!grp) continue;
    const grpTokens = grp.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    if (used + grpTokens > available) break;
    keptRev.push(grp);
    used += grpTokens;
  }

  return {
    messages: [...systemMsgs, ...keptRev.reverse().flat(), ...tail],
    fits: true,
  };
}
