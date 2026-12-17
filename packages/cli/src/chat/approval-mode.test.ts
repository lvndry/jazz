import { mkdtempSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJazzStateServiceLayer } from "@jazz/adapters/jazz-state";
import type { JazzStateService } from "@jazz/core/interfaces/jazz-state";
import { shouldAutoApprove } from "@jazz/core/types/tools";
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  chatModeForPolicy,
  lastUsedChatMode,
  policyForChatMode,
  rememberLastUsedChatMode,
  SAFE_MODE_POLICY,
  startingChatMode,
} from "./approval-mode";

describe("chat approval modes", () => {
  it("runs safe mode at the low-risk tier, so only high-risk calls ask", () => {
    expect(policyForChatMode("safe")).toBe("low-risk");
    expect(shouldAutoApprove("read-only", SAFE_MODE_POLICY)).toBe(true);
    expect(shouldAutoApprove("low-risk", SAFE_MODE_POLICY)).toBe(true);
    expect(shouldAutoApprove("high-risk", SAFE_MODE_POLICY)).toBe(false);
    expect(shouldAutoApprove("unknown", SAFE_MODE_POLICY)).toBe(false);
  });

  it("runs yolo mode approving everything", () => {
    expect(shouldAutoApprove("high-risk", policyForChatMode("yolo"))).toBe(true);
  });

  it("reads a policy back as the mode it belongs to", () => {
    expect(chatModeForPolicy("low-risk")).toBe("safe");
    expect(chatModeForPolicy(undefined)).toBe("safe");
    expect(chatModeForPolicy(true)).toBe("yolo");
    expect(chatModeForPolicy("high-risk")).toBe("yolo");
  });

  it("opens a conversation in its recorded mode, else the last-used one, else the configured default, else safe", () => {
    const yoloDefault = { defaultApprovalMode: "yolo" } as const;
    expect(
      startingChatMode({ recorded: "yolo", lastUsed: "safe" }, { defaultApprovalMode: "safe" }),
    ).toBe("yolo");
    expect(startingChatMode({ recorded: "safe", lastUsed: "yolo" }, yoloDefault)).toBe("safe");
    expect(startingChatMode({ recorded: undefined, lastUsed: "safe" }, yoloDefault)).toBe("safe");
    expect(startingChatMode({ recorded: undefined, lastUsed: "yolo" }, {})).toBe("yolo");
    expect(startingChatMode({ recorded: undefined, lastUsed: undefined }, yoloDefault)).toBe(
      "yolo",
    );
    expect(startingChatMode({ recorded: undefined, lastUsed: undefined }, undefined)).toBe("safe");
  });

  it("remembers the last-used mode in state.json across processes", async () => {
    const statePath = path.join(mkdtempSync(path.join(os.tmpdir(), "jazz-mode-")), "state.json");
    const inFreshProcess = <A>(effect: Effect.Effect<A, Error, JazzStateService>) =>
      Effect.runPromise(effect.pipe(Effect.provide(createJazzStateServiceLayer({ statePath }))));

    expect(await inFreshProcess(lastUsedChatMode())).toBeUndefined();
    await inFreshProcess(rememberLastUsedChatMode("yolo"));
    expect(await inFreshProcess(lastUsedChatMode())).toBe("yolo");
    await inFreshProcess(rememberLastUsedChatMode("safe"));
    expect(await inFreshProcess(lastUsedChatMode())).toBe("safe");
  });

  it("ignores a remembered value that is not a mode", async () => {
    const statePath = path.join(mkdtempSync(path.join(os.tmpdir(), "jazz-mode-")), "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({ schemaVersion: 1, chat: { lastApprovalMode: "max" } }),
    );
    const remembered = await Effect.runPromise(
      lastUsedChatMode().pipe(Effect.provide(createJazzStateServiceLayer({ statePath }))),
    );
    expect(remembered).toBeUndefined();
  });
});
