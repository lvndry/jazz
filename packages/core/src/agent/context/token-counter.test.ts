import { beforeAll, describe, expect, it } from "bun:test";
import type { ChatMessage } from "@/core/types/message";
import {
  ensureGptEncoders,
  inferFamily,
  resetGptEncodersForTests,
  type ModelHint,
  TokenCounter,
} from "./token-counter";

// The counter lazy-loads the encoders in the background; tests assert exact
// counts, so wait for the encoders explicitly.
let countCl100k: (text: string) => number;
let countO200k: (text: string) => number;
beforeAll(async () => {
  const [cl100k, o200k] = await Promise.all([
    import("gpt-tokenizer/encoding/cl100k_base"),
    import("gpt-tokenizer/encoding/o200k_base"),
    ensureGptEncoders(),
  ]);
  countCl100k = cl100k.countTokens;
  countO200k = o200k.countTokens;
});

const sysMsg = (content: string): ChatMessage => ({ role: "system", content });
const userMsg = (content: string): ChatMessage => ({ role: "user", content });
const assistantMsg = (content: string): ChatMessage => ({ role: "assistant", content });

describe("inferFamily", () => {
  const cases: Array<[ModelHint, ReturnType<typeof inferFamily>]> = [
    [{ provider: "openai", modelId: "gpt-4o" }, "openai-o200k"],
    [{ provider: "openai", modelId: "gpt-4o-mini" }, "openai-o200k"],
    [{ provider: "openai", modelId: "gpt-5" }, "openai-o200k"],
    [{ provider: "openai", modelId: "gpt-5-mini" }, "openai-o200k"],
    [{ provider: "openai", modelId: "gpt-4.1" }, "openai-o200k"],
    [{ provider: "openai", modelId: "gpt-4-turbo" }, "openai-cl100k"],
    [{ provider: "openai", modelId: "gpt-3.5-turbo" }, "openai-cl100k"],
    [{ provider: "openai", modelId: "o1-mini" }, "openai-o200k"],
    [{ provider: "openai", modelId: "o3-mini" }, "openai-o200k"],
    [{ provider: "anthropic", modelId: "claude-opus-4-6" }, "anthropic"],
    [{ provider: "openrouter", modelId: "anthropic/claude-3.5-sonnet" }, "anthropic"],
    [{ provider: "gemini", modelId: "gemini-2.5-pro" }, "gemini"],
    [{ provider: "openrouter", modelId: "google/gemini-2.5-flash" }, "gemini"],
    [{ provider: "mistral", modelId: "mistral-large-latest" }, "mistral"],
    [{ provider: "mistral", modelId: "ministral-8b-latest" }, "mistral"],
    [{ provider: "groq", modelId: "llama-3.1-70b" }, "llama"],
    [{ provider: "alibaba", modelId: "qwen3-max" }, "qwen"],
    [{ provider: "moonshotai", modelId: "kimi-k2" }, "qwen"],
    [{ provider: "minimax", modelId: "MiniMax-M2" }, "qwen"],
    [{ provider: "zhipuai", modelId: "glm-4.6" }, "qwen"],
    [{ provider: "openrouter", modelId: "z-ai/glm-4.6" }, "qwen"],
    [{ provider: "deepseek", modelId: "deepseek-chat" }, "deepseek"],
    [{ provider: "xai", modelId: "grok-4-fast-reasoning" }, "unknown"],
    [{ provider: "", modelId: "" }, "unknown"],
  ];

  for (const [hint, expected] of cases) {
    it(`infers ${expected} for ${hint.provider}/${hint.modelId}`, () => {
      expect(inferFamily(hint)).toBe(expected);
    });
  }
});

describe("TokenCounter — OpenAI families use gpt-tokenizer (exact)", () => {
  it("o200k encoding matches gpt-tokenizer count for plain text", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
    const text = "The quick brown fox jumps over the lazy dog. Repeat 3 times.";

    expect(counter.countText(text, hint)).toBe(countO200k(text));
  });

  it("cl100k encoding matches gpt-tokenizer count for plain text", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "openai", modelId: "gpt-4-turbo" };
    const text = "The quick brown fox jumps over the lazy dog.";

    expect(counter.countText(text, hint)).toBe(countCl100k(text));
  });

  it("o200k handles JSON tool-call content via the encoder, not heuristic", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "openai", modelId: "gpt-5-mini" };
    const json = JSON.stringify({
      tool: "git_status",
      args: { porcelain: true, branch: "main" },
      meta: { iteration: 3 },
    });

    // Native encoder typically counts JSON in noticeably different counts than
    // length/4. Just assert we used the encoder (which we can verify by
    // matching its output exactly).
    expect(counter.countText(json, hint)).toBe(countO200k(json));
  });

  it("returns 0 for empty text", () => {
    const counter = new TokenCounter();
    expect(counter.countText("", { provider: "openai", modelId: "gpt-4o" })).toBe(0);
  });
});

describe("TokenCounter — encoders still loading (ratio fallback window)", () => {
  it("prices OpenAI text with the family default ratio, not the encoder", () => {
    resetGptEncodersForTests();
    try {
      const counter = new TokenCounter();
      const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
      const text = "a".repeat(80);

      // Same math as the non-tokenizer families until the encoder has loaded.
      expect(counter.countText(text, hint)).toBe(Math.ceil(80 / 4.0));
    } finally {
      // Load the encoders again for any later test.
      void ensureGptEncoders();
    }
  });

  it("a count before the encoder has loaded starts loading; the next count is exact", async () => {
    resetGptEncodersForTests();
    try {
      const counter = new TokenCounter();
      const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
      const text = "a".repeat(80);

      // This call estimates, but its backstop kicks off the load.
      expect(counter.countText(text, hint)).toBe(Math.ceil(80 / 4.0));
      await ensureGptEncoders();
      expect(counter.countText(text, hint)).toBe(countO200k(text));
    } finally {
      void ensureGptEncoders();
    }
  });

  it("does not message-cache the estimate, so the first exact count supersedes it", async () => {
    resetGptEncodersForTests();
    try {
      const counter = new TokenCounter();
      const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
      const message = userMsg("a".repeat(80));

      // Encoders not yet loaded: the message is priced by ratio and must not
      // be cached, so it is re-priced (exactly) once the encoder has loaded.
      const estimate = counter.countMessage(message, hint);
      await ensureGptEncoders();
      const exact = counter.countMessage(message, hint);

      expect(estimate).not.toBe(exact);
      expect(exact).toBe(countO200k("a".repeat(80)) + 4);

      // A second call after the encoders arrive is now cached and stable.
      expect(counter.countMessage(message, hint)).toBe(exact);
    } finally {
      void ensureGptEncoders();
    }
  });
});

describe("TokenCounter — non-OpenAI families use ratio fallback", () => {
  it("Anthropic uses ~3.5 chars/token by default", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };
    // 70 chars / 3.5 = 20 tokens (ceil applies)
    const text = "a".repeat(70);

    expect(counter.countText(text, hint)).toBe(Math.ceil(70 / 3.5));
  });

  it("Google uses ~4.0 chars/token by default", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "gemini", modelId: "gemini-2.5-pro" };
    const text = "a".repeat(80);

    expect(counter.countText(text, hint)).toBe(Math.ceil(80 / 4.0));
  });

  it("Llama-style models use ~3.6 chars/token by default", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "groq", modelId: "llama-3.1-70b" };
    const text = "a".repeat(72);

    expect(counter.countText(text, hint)).toBe(Math.ceil(72 / 3.6));
  });

  it("Unknown family falls back to 4.0 chars/token", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "xai", modelId: "grok-4-fast-reasoning" };
    const text = "a".repeat(40);

    expect(counter.countText(text, hint)).toBe(10);
  });
});

describe("TokenCounter — message-level counting", () => {
  it("includes per-message overhead", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
    const tokens = counter.countMessage(userMsg(""), hint);

    // Just the per-message base overhead (4) when content is empty
    expect(tokens).toBe(4);
  });

  it("memoizes per message object, so re-counting history is free until objects are recreated", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
    const message = userMsg("a message long enough to have a distinctive count");

    const first = counter.countMessage(message, hint);
    (message as { content: string }).content = "far longer replacement content ".repeat(20);
    const second = counter.countMessage(message, hint);
    expect(second).toBe(first);

    const recreated = counter.countMessage({ ...message }, hint);
    expect(recreated).not.toBe(first);
  });

  it("adds tool_calls JSON to the count", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
    const withCalls: ChatMessage = {
      role: "assistant",
      content: "I'll check the status.",
      tool_calls: [
        { id: "1", type: "function", function: { name: "git_status", arguments: "{}" } },
      ],
    };

    const without = counter.countMessage(assistantMsg("I'll check the status."), hint);
    const with_ = counter.countMessage(withCalls, hint);

    expect(with_).toBeGreaterThan(without);
  });

  it("counts tool result messages with overhead", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
    const tool: ChatMessage = {
      role: "tool",
      content: "On branch main, working tree clean.",
      tool_call_id: "1",
    };

    expect(counter.countMessage(tool, hint)).toBeGreaterThan(0);
  });

  it("memoizes per (message, model) — repeated calls return cached value", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
    const msg = userMsg("Hello world");

    const first = counter.countMessage(msg, hint);
    const second = counter.countMessage(msg, hint);

    expect(first).toBe(second);
  });

  it("countMessages sums across the array", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "openai", modelId: "gpt-4o" };
    const msgs = [sysMsg("System"), userMsg("Hi"), assistantMsg("Hello")];

    const sum = counter.countMessages(msgs, hint);
    const individual = msgs.reduce((acc, message) => acc + counter.countMessage(message, hint), 0);

    expect(sum).toBe(individual);
  });
});

describe("TokenCounter — calibration converges to authoritative truth", () => {
  it("first calibration sets the ratio to the observed value", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };
    const msgs = [userMsg("a".repeat(700))];

    // Before calibration: 700 / 3.5 = 200 tokens
    expect(counter.countText("a".repeat(700), hint)).toBe(200);

    // Provider says actual was 175 tokens. Ratio should now be 700/175 = 4.0
    counter.calibrate(175, msgs, hint);
    expect(counter.getRatio(hint)).toBeCloseTo(4.0, 2);

    // Subsequent estimate uses the new ratio
    expect(counter.countText("a".repeat(700), hint)).toBe(Math.ceil(700 / 4.0));
  });

  it("subsequent calibrations smooth toward the new value (not whiplash)", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };
    const msgs = [userMsg("a".repeat(700))];

    // Calibration 1: ratio = 4.0
    counter.calibrate(175, msgs, hint);
    expect(counter.getRatio(hint)).toBeCloseTo(4.0, 2);

    // Calibration 2: observed ratio 3.0 (700/233 ≈ 3.0). Smoothing 0.7 means
    // new = 0.7 * 3.0 + 0.3 * 4.0 = 3.3
    counter.calibrate(233, msgs, hint);
    const ratio = counter.getRatio(hint);
    expect(ratio).toBeGreaterThan(3.0);
    expect(ratio).toBeLessThan(4.0);
  });

  it("clamps ratios outside the [2.0, 6.0] sane range", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };
    const msgs = [userMsg("a".repeat(100))];

    // Bogus usage report: 10000 tokens for 100 chars (ratio 0.01).
    // Should clamp to 2.0.
    counter.calibrate(10_000, msgs, hint);
    expect(counter.getRatio(hint)).toBe(2.0);

    // Reset and try the high end.
    counter.reset();
    // Bogus usage: 5 tokens for 100 chars (ratio 20). Clamp to 6.0.
    counter.calibrate(5, msgs, hint);
    expect(counter.getRatio(hint)).toBe(6.0);
  });

  it("ignores calibration with zero or negative authoritative count", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };
    const before = counter.getRatio(hint);

    counter.calibrate(0, [userMsg("x".repeat(100))], hint);
    counter.calibrate(-1, [userMsg("x".repeat(100))], hint);

    expect(counter.getRatio(hint)).toBe(before);
  });

  it("ignores calibration with empty messages", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };
    const before = counter.getRatio(hint);

    counter.calibrate(100, [], hint);
    counter.calibrate(100, [userMsg("")], hint);

    expect(counter.getRatio(hint)).toBe(before);
  });

  it("calibration is per-model (anthropic ratio doesn't affect gemini)", () => {
    const counter = new TokenCounter();
    const anthropicHint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };
    const geminiHint: ModelHint = { provider: "gemini", modelId: "gemini-2.5-pro" };

    counter.calibrate(175, [userMsg("a".repeat(700))], anthropicHint);

    expect(counter.getRatio(anthropicHint)).toBeCloseTo(4.0, 2);
    expect(counter.getRatio(geminiHint)).toBe(4.0); // gemini default unchanged
  });

  it("calibration invalidates the message cache so new ratio takes effect", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };
    const msg = userMsg("a".repeat(700));

    const before = counter.countMessage(msg, hint);
    counter.calibrate(175, [msg], hint); // ratio 4.0 vs default 3.5
    const after = counter.countMessage(msg, hint);

    expect(after).toBeLessThan(before);
  });
});

describe("TokenCounter — defensive paths", () => {
  it("does not throw on a hint with no provider or model", () => {
    const counter = new TokenCounter();
    expect(() => counter.countText("hello", { provider: "", modelId: "" })).not.toThrow();
  });

  it("reset clears all calibration state", () => {
    const counter = new TokenCounter();
    const hint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };

    counter.calibrate(175, [userMsg("a".repeat(700))], hint);
    expect(counter.getRatio(hint)).toBeCloseTo(4.0, 2);

    counter.reset();
    expect(counter.getRatio(hint)).toBe(3.5);
  });
});

describe("request overhead", () => {
  const hint = { provider: "openai", modelId: "gpt-4o" };

  function messages(count: number): ChatMessage[] {
    return Array.from({ length: count }, (_, index) => ({
      role: "user" as const,
      content: `message ${index} ` + "content ".repeat(50),
    }));
  }

  it("is zero before any authoritative usage report", () => {
    const counter = new TokenCounter();
    expect(counter.overheadFor(hint)).toBe(0);
  });

  it("measures exactly what the provider counted beyond our messages", () => {
    const counter = new TokenCounter();
    const msgs = messages(5);
    const exactMessageTokens = counter.countMessages(msgs, hint);
    const trueOverhead = 12_000;

    counter.calibrate(exactMessageTokens + trueOverhead, msgs, hint);

    // gpt-4o is tokenizer-backed, so the message estimate is exact and the
    // remainder is the overhead with no approximation involved.
    expect(counter.overheadFor(hint)).toBe(trueOverhead);
  });

  it("converges on a stable overhead across repeated reports", () => {
    const counter = new TokenCounter();
    const trueOverhead = 9_000;
    const estimates: number[] = [];

    for (let call = 0; call < 5; call++) {
      const msgs = messages(3 + call);
      const exact = counter.countMessages(msgs, hint);
      counter.calibrate(exact + trueOverhead, msgs, hint);
      estimates.push(counter.overheadFor(hint));
    }

    // Stable rather than oscillating: every reading lands on the true value.
    for (const estimate of estimates) {
      expect(estimate).toBe(trueOverhead);
    }
  });

  it("does not go negative when the provider reports fewer tokens than estimated", () => {
    const counter = new TokenCounter();
    const msgs = messages(5);
    counter.calibrate(1, msgs, hint);
    expect(counter.overheadFor(hint)).toBe(0);
  });

  it("keeps overhead per model", () => {
    const counter = new TokenCounter();
    const msgs = messages(4);
    const exact = counter.countMessages(msgs, hint);
    counter.calibrate(exact + 5_000, msgs, hint);

    expect(counter.overheadFor(hint)).toBe(5_000);
    expect(counter.overheadFor({ provider: "openai", modelId: "gpt-4" })).toBe(0);
  });

  it("is cleared by reset", () => {
    const counter = new TokenCounter();
    const msgs = messages(4);
    counter.calibrate(counter.countMessages(msgs, hint) + 3_000, msgs, hint);
    counter.reset();
    expect(counter.overheadFor(hint)).toBe(0);
  });
});

describe("TokenCounter — replayed reasoning", () => {
  const vllmHint: ModelHint = { provider: "vllm", modelId: "qwen4-35b-a3b" };
  const reasoning = "r".repeat(7_000);

  const thinkingAssistant = (provider: string): ChatMessage => ({
    role: "assistant",
    content: "Sunny.",
    reasoning_parts: [{ text: reasoning, provider }],
  });

  const conversation = (provider: string): ChatMessage[] => [
    userMsg("What is the weather in Lyon?"),
    thinkingAssistant(provider),
    userMsg("And tomorrow?"),
  ];

  const withoutReasoning = (messages: ChatMessage[]): ChatMessage[] =>
    messages.map(({ reasoning_parts: _dropped, ...rest }) => rest);

  it("counts reasoning a vLLM request replays from earlier turns", () => {
    const counter = new TokenCounter();
    const messages = conversation("vllm");

    expect(counter.countMessages(messages, vllmHint)).toBe(
      counter.countMessages(withoutReasoning(messages), vllmHint) +
        counter.countText(reasoning, vllmHint),
    );
  });

  it("does not count reasoning a provider never receives back", () => {
    const counter = new TokenCounter();
    const ollamaHint: ModelHint = { provider: "ollama", modelId: "qwen3:8b" };
    const messages = conversation("ollama");

    expect(counter.countMessages(messages, ollamaHint)).toBe(
      counter.countMessages(withoutReasoning(messages), ollamaHint),
    );
  });

  it("does not count reasoning another provider produced", () => {
    const counter = new TokenCounter();
    const messages = conversation("ollama");

    expect(counter.countMessages(messages, vllmHint)).toBe(
      counter.countMessages(withoutReasoning(messages), vllmHint),
    );
  });

  it("counts current-turn reasoning only after the last user message", () => {
    const counter = new TokenCounter();
    const anthropicHint: ModelHint = { provider: "anthropic", modelId: "claude-opus-4-6" };
    const earlierTurn = conversation("anthropic");
    const inFlightTurn = [...earlierTurn, thinkingAssistant("anthropic")];

    expect(counter.countMessages(earlierTurn, anthropicHint)).toBe(
      counter.countMessages(withoutReasoning(earlierTurn), anthropicHint),
    );
    expect(counter.countMessages(inFlightTurn, anthropicHint)).toBe(
      counter.countMessages(withoutReasoning(inFlightTurn), anthropicHint) +
        counter.countText(reasoning, anthropicHint),
    );
  });

  it("counts a single message's reasoning only when the caller says it is sent", () => {
    const counter = new TokenCounter();
    const message = thinkingAssistant("vllm");
    const textOnly = counter.countMessage(message, vllmHint);

    expect(textOnly).toBe(counter.countMessage({ role: "assistant", content: "Sunny." }, vllmHint));
    expect(counter.countMessage(message, vllmHint, { includeReplayedReasoning: true })).toBe(
      textOnly + counter.countText(reasoning, vllmHint),
    );
  });

  it("counts only the current tool loop's reasoning for a vLLM model other than Qwen4", () => {
    const counter = new TokenCounter();
    const qwen3Hint: ModelHint = { provider: "vllm", modelId: "qwen3.8-27b" };
    const messages = conversation("vllm");

    expect(counter.countMessages(messages, qwen3Hint)).toBe(
      counter.countMessages(withoutReasoning(messages), qwen3Hint),
    );
  });

  it("calibrates against the replayed reasoning the provider counted", () => {
    const counter = new TokenCounter();
    const messages = conversation("vllm");
    const sentCharacters =
      messages.reduce((total, message) => total + message.content.length, 0) + reasoning.length;

    counter.calibrate(sentCharacters / 4, messages, vllmHint);

    expect(counter.getRatio(vllmHint)).toBeCloseTo(4, 2);
  });
});
