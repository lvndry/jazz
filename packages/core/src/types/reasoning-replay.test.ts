import { describe, expect, it } from "bun:test";
import {
  isQwen4Model,
  replayedReasoningMessageIndices,
  resolveReasoningReplay,
} from "./reasoning-replay";

describe("isQwen4Model", () => {
  it.each(["qwen4-35b-a3b", "Qwen/Qwen4-35B-A3B", "qwen4", "qwen-4.5-max", "qwen4:35b"])(
    "matches %s",
    (modelName) => {
      expect(isQwen4Model(modelName)).toBe(true);
    },
  );

  it.each(["qwen3.8-27b", "qwen40-test", "Qwen/Qwen3-8B", "llama-4", undefined])(
    "does not match %s",
    (modelName) => {
      expect(isQwen4Model(modelName)).toBe(false);
    },
  );
});

describe("resolveReasoningReplay on vLLM", () => {
  it("replays every turn for Qwen4 and the current tool loop for other models", () => {
    expect(resolveReasoningReplay("vllm", "qwen4-35b-a3b").scope).toBe("all-turns");
    expect(resolveReasoningReplay("vllm", "qwen3.8-27b").scope).toBe("current-turn");
    expect(resolveReasoningReplay("vllm", undefined).scope).toBe("current-turn");
  });
});

describe("replayedReasoningMessageIndices", () => {
  const messages = [
    { role: "system" },
    { role: "user" },
    { role: "assistant" },
    { role: "user" },
    { role: "assistant" },
    { role: "tool" },
    { role: "user", kind: "ephemeral" },
    { role: "assistant" },
  ];

  it("returns the assistant messages after the turn's user message for a current-turn policy", () => {
    expect([...replayedReasoningMessageIndices(messages, "vllm", "qwen3.8-27b")]).toEqual([4, 7]);
  });

  it("returns every assistant message for an all-turns policy", () => {
    expect([...replayedReasoningMessageIndices(messages, "vllm", "qwen4-35b-a3b")]).toEqual([
      2, 4, 7,
    ]);
  });

  it("returns nothing for a provider that replays no reasoning", () => {
    expect(replayedReasoningMessageIndices(messages, "ollama", "qwen3:8b").size).toBe(0);
  });
});
