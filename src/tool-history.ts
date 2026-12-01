import type { ModelMessage } from "@valethq/sdk";

export const MAX_TOOL_EXCERPT = 2048;
export const HISTORICAL_TOOL_BUDGET = 16384;

export interface HistoricalResult {
  message: Extract<ModelMessage, { role: "tool" }>;
  seq: number;
}

/** Apply one allowance across replayed text, prioritizing recent calls. Stored evidence is never edited. */
export function boundHistoricalResults(results: HistoricalResult[]): void {
  let remaining = HISTORICAL_TOOL_BUDGET;
  for (let i = results.length - 1; i >= 0; i--) {
    const { message, seq } = results[i]!;
    const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    const keep = Math.min(remaining, MAX_TOOL_EXCERPT, text.length);
    remaining -= keep;
    if (keep === text.length) continue;
    const tail = Math.floor(keep / 3);
    const marker = `[${text.length - keep} chars omitted. garage_notebook read_tool_output: messageSeq=${seq}, callId=${JSON.stringify(message.callId)}]`;
    const excerpt = [text.slice(0, keep - tail), marker, tail ? text.slice(-tail) : ""]
      .filter(Boolean)
      .join("\n");
    message.content = [
      { type: "text", text: excerpt },
      ...message.content.filter((block) => block.type !== "text"),
    ];
  }
}
