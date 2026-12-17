/**
 * The two approval modes interactive chat offers, as policies.
 *
 * Safe mode is the `low-risk` tier: someone is at the keyboard, so the command classifier
 * runs, read-only and low-risk tools and commands proceed, and anything high-risk asks.
 * Yolo is `true`, which approves everything. A resumed conversation starts in the mode it was
 * last in; a new one starts in the mode the last chat used, else in `chat.defaultApprovalMode`,
 * else in safe mode. `/mode`, Shift+Tab and the fullscreen toggle switch it. A run with no
 * policy at all (an unattended one nobody granted a tier) is stricter than either: nothing clears.
 */
import { JazzStateServiceTag, type JazzStateService } from "@jazz/core/interfaces/jazz-state";
import type { ChatApprovalMode, ChatConfig } from "@jazz/core/types/config";
import type { AutoApprovePolicy } from "@jazz/core/types/tools";
import { Effect } from "effect";

export const SAFE_MODE_POLICY = "low-risk" as const satisfies AutoApprovePolicy;
export const YOLO_MODE_POLICY = true as const satisfies AutoApprovePolicy;
export const APPROVE_AND_SWITCH_TO_YOLO = {
  label: "Accept and switch to yolo mode",
  value: "switch_to_yolo",
} as const;

export function policyForChatMode(mode: ChatApprovalMode): AutoApprovePolicy {
  return mode === "yolo" ? YOLO_MODE_POLICY : SAFE_MODE_POLICY;
}

export function chatModeForPolicy(policy: AutoApprovePolicy | undefined): ChatApprovalMode {
  return policy === true || policy === "high-risk" ? "yolo" : "safe";
}

/** Where `state.json` keeps the mode the last chat was in, so a new chat can start in it. */
export const LAST_APPROVAL_MODE_STATE_KEY = "chat.lastApprovalMode";

/**
 * The mode a conversation opens in: the one it recorded, else the one the last chat used, else
 * the configured default, else safe.
 */
export function startingChatMode(
  remembered: {
    readonly recorded: ChatApprovalMode | undefined;
    readonly lastUsed: ChatApprovalMode | undefined;
  },
  chatConfig: ChatConfig | undefined,
): ChatApprovalMode {
  return remembered.recorded ?? remembered.lastUsed ?? chatConfig?.defaultApprovalMode ?? "safe";
}

/** The mode the last chat was in, or undefined when none was remembered or the value is not a mode. */
export function lastUsedChatMode(): Effect.Effect<
  ChatApprovalMode | undefined,
  never,
  JazzStateService
> {
  return Effect.gen(function* () {
    const jazzState = yield* JazzStateServiceTag;
    const stored = yield* jazzState.get<unknown>(LAST_APPROVAL_MODE_STATE_KEY);
    return stored === "safe" || stored === "yolo" ? stored : undefined;
  });
}

/** Remember `mode` as the one the last chat used; fails when `state.json` cannot be written. */
export function rememberLastUsedChatMode(
  mode: ChatApprovalMode,
): Effect.Effect<void, Error, JazzStateService> {
  return Effect.gen(function* () {
    const jazzState = yield* JazzStateServiceTag;
    yield* jazzState.set(LAST_APPROVAL_MODE_STATE_KEY, mode);
  });
}
