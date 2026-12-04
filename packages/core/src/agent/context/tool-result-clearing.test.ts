import { describe, expect, it } from "bun:test";
import type { ChatMessage } from "@/core/types/message";
import {
  clearToolResults,
  PROTECTED_TOOL_CYCLES,
  toolResultsProtectFromIndex,
  clearSkipReason,
  minimumClearReclaimTokens,
  newlyClearedIds,
} from "./tool-result-clearing";

const modelHint = { provider: "openai", modelId: "gpt-4o" };

const overBudget = { currentTokens: 1_000_000, budgetTokens: 0 };

const fixedCounter = {
  countMessage: (message: ChatMessage) => Math.ceil((message.content?.length ?? 0) / 4),
  countMessages: (messages: readonly ChatMessage[]) =>
    messages.reduce((total, message) => total + Math.ceil((message.content?.length ?? 0) / 4), 0),
} as any;

function bigResult(callId: string): ChatMessage {
  return { role: "tool", tool_call_id: callId, content: "x".repeat(20_000) } as ChatMessage;
}

function assistantCall(callId: string, toolName: string): ChatMessage {
  return {
    role: "assistant",
    content: "",
    tool_calls: [{ id: callId, type: "function", function: { name: toolName, arguments: "{}" } }],
  } as ChatMessage;
}

/** system + N (assistant call, tool result) pairs + a trailing user turn. */
function conversation(pairs: number): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "system", content: "system" }];
  for (let index = 0; index < pairs; index++) {
    messages.push({ role: "user", content: `ask ${index}` });
    messages.push(assistantCall(`call_${index}`, "read_file"));
    messages.push(bigResult(`call_${index}`));
  }
  return messages;
}

describe("toolResultsProtectFromIndex", () => {
  function callIndexes(messages: readonly ChatMessage[]): number[] {
    return messages.flatMap((message, index) =>
      message.role === "assistant" && message.tool_calls?.length ? [index] : [],
    );
  }

  it("protects the last PROTECTED_TOOL_CYCLES cycles so evidence survives a read-compare-edit", () => {
    const messages = conversation(PROTECTED_TOOL_CYCLES + 3);
    const calls = callIndexes(messages);
    expect(calls.at(-PROTECTED_TOOL_CYCLES)).toBe(toolResultsProtectFromIndex(messages));
  });

  it("protects everything when the transcript has fewer cycles than the window", () => {
    const messages = conversation(2);
    expect(callIndexes(messages)[0]).toBe(toolResultsProtectFromIndex(messages));
  });

  it("keeps protecting after a plain assistant reply; the cycles behind it are still recent", () => {
    const messages = [
      ...conversation(2),
      { role: "assistant", content: "here is the answer" } as ChatMessage,
    ];
    expect(callIndexes(messages)[0]).toBe(toolResultsProtectFromIndex(messages));
  });

  it("protects nothing when there are no tool cycles", () => {
    const messages: ChatMessage[] = [{ role: "system", content: "system" }];
    expect(toolResultsProtectFromIndex(messages)).toBe(messages.length);
  });
});

describe("clearToolResults", () => {
  it("replaces old large results with a placeholder while keeping the message", () => {
    const messages = conversation(10);
    const outcome = clearToolResults(messages, {
      ...overBudget,
      protectedFromIndex: messages.length,
      modelHint,
      tokenCounter: fixedCounter,
    });

    expect(outcome.clearedCount).toBeGreaterThan(0);
    expect(outcome.tokensReclaimed).toBeGreaterThan(0);

    const clearedMessages = outcome.messages.filter((message) => message.cleared);
    for (const message of clearedMessages) {
      expect(message.role).toBe("tool");
      expect(message.tool_call_id).toBeDefined();
      expect(message.content).toContain("tool result cleared");
      expect(message.content).toContain("read_file");
    }
  });

  it("points at retrieve_tool_result when the body was persisted", () => {
    const messages = conversation(4);
    const outcome = clearToolResults(messages, {
      ...overBudget,
      protectedFromIndex: messages.length,
      modelHint,
      tokenCounter: fixedCounter,
      retrievableIds: new Set(["call_0", "call_1"]),
    });

    const call0 = outcome.messages.find((message) => message.tool_call_id === "call_0");
    expect(call0?.content).toContain("retrieve_tool_result");
    expect(call0?.content).toContain("call_0");
    const call2 = outcome.messages.find((message) => message.tool_call_id === "call_2");
    expect(call2?.content).toContain("Re-run the tool");
  });

  it("never orphans a tool result from its assistant call", () => {
    const messages = conversation(10);
    const outcome = clearToolResults(messages, {
      ...overBudget,
      protectedFromIndex: messages.length,
      modelHint,
      tokenCounter: fixedCounter,
    });

    const toolCallIds = new Set(
      outcome.messages.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? []),
    );
    for (const message of outcome.messages) {
      if (message.role === "tool" && message.tool_call_id) {
        expect(toolCallIds.has(message.tool_call_id)).toBe(true);
      }
    }
    expect(outcome.messages.length).toBe(messages.length);
  });

  it("leaves the live tool cycle untouched", () => {
    const messages = conversation(10);
    const protectedFromIndex = toolResultsProtectFromIndex(messages);
    const outcome = clearToolResults(messages, {
      ...overBudget,
      protectedFromIndex,
      modelHint,
      tokenCounter: fixedCounter,
    });

    for (let index = protectedFromIndex; index < outcome.messages.length; index++) {
      expect(outcome.messages[index]?.cleared).toBeUndefined();
    }
    expect(outcome.clearedCount).toBeGreaterThan(0);
  });

  it("ignores results below the size floor", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "system" },
      ...Array.from({ length: 12 }, (_, index) => [
        { role: "user", content: `ask ${index}` } as ChatMessage,
        assistantCall(`call_${index}`, "grep"),
        { role: "tool", tool_call_id: `call_${index}`, content: "tiny" } as ChatMessage,
      ]).flat(),
    ];

    const outcome = clearToolResults(messages, {
      ...overBudget,
      protectedFromIndex: messages.length,
      modelHint,
      tokenCounter: fixedCounter,
    });

    expect(outcome.clearedCount).toBe(0);
    expect(outcome.tokensReclaimed).toBe(0);
  });

  it("is idempotent — a second pass clears nothing new", () => {
    const messages = conversation(12);
    const first = clearToolResults(messages, {
      ...overBudget,
      protectedFromIndex: messages.length,
      modelHint,
      tokenCounter: fixedCounter,
    });
    const second = clearToolResults(first.messages, {
      ...overBudget,
      protectedFromIndex: first.messages.length,
      modelHint,
      tokenCounter: fixedCounter,
    });

    expect(first.clearedCount).toBeGreaterThan(0);
    expect(second.clearedCount).toBe(0);
  });

  it("clears the oldest results first and stops at the clear target", () => {
    const messages = conversation(12);
    const outcome = clearToolResults(messages, {
      protectedFromIndex: messages.length,
      modelHint,
      tokenCounter: fixedCounter,
      currentTokens: 52_000,
      budgetTokens: 100_000,
    });

    const cleared = outcome.messages
      .filter((message) => message.role === "tool" && message.cleared)
      .map((message) => message.tool_call_id);
    expect(cleared).toEqual(["call_0", "call_1", "call_2"]);
    expect(outcome.tokensReclaimed).toBeGreaterThanOrEqual(12_000);
  });

  it("returns the same array reference when nothing qualifies", () => {
    const tiny: ChatMessage[] = [
      { role: "system", content: "system" },
      assistantCall("call_tiny", "grep"),
      { role: "tool", tool_call_id: "call_tiny", content: "tiny" } as ChatMessage,
    ];
    const outcome = clearToolResults(tiny, {
      ...overBudget,
      protectedFromIndex: tiny.length,
      modelHint,
      tokenCounter: fixedCounter,
    });
    expect(outcome.clearedCount).toBe(0);
    expect(outcome.messages).toBe(tiny);
  });
});

describe("newlyClearedIds", () => {
  it("names only results stubbed by this pass, not ones already stubbed before it", () => {
    const stub = (callId: string) =>
      ({ role: "tool", tool_call_id: callId, content: "[stub]", cleared: true }) as ChatMessage;
    const verbatim = (callId: string) =>
      ({ role: "tool", tool_call_id: callId, content: "body" }) as ChatMessage;
    const before = [stub("call_old"), verbatim("call_new"), verbatim("call_live")];
    const after = [stub("call_old"), stub("call_new"), verbatim("call_live")];
    expect(newlyClearedIds(before, after)).toEqual(["call_new"]);
  });
});

describe("clearSkipReason", () => {
  const budgetTokens = 262_144;
  const floor = minimumClearReclaimTokens(budgetTokens);

  it("applies a clear that reaches the minimum reclaim", () => {
    expect(clearSkipReason({ clearedCount: 3, tokensReclaimed: floor }, budgetTokens)).toBe(
      undefined,
    );
  });

  it("drops a clear that stubs one small result that just aged out of the protected window", () => {
    expect(clearSkipReason({ clearedCount: 1, tokensReclaimed: 228 }, budgetTokens)).toBe(
      "below minimum reclaim",
    );
  });

  it("reports nothing eligible when no result was stubbed", () => {
    expect(clearSkipReason({ clearedCount: 0, tokensReclaimed: 0 }, budgetTokens)).toBe(
      "nothing eligible",
    );
  });
});
