/**
 * The two approval modes interactive chat offers, as policies.
 *
 * Safe mode is the `low-risk` tier: someone is at the keyboard, so the command classifier
 * runs, read-only and low-risk tools and commands proceed, and anything high-risk asks.
 * Yolo is `true`, which approves everything. A conversation starts in the mode it was last in,
 * else in `chat.defaultApprovalMode`, else in safe mode; `/mode`, Shift+Tab and the fullscreen
 * toggle switch it. A run with no policy at all (an unattended one nobody granted a tier) is
 * stricter than either: nothing clears.
 */
import type { ChatApprovalMode, ChatConfig } from "@jazz/core/types/config";
import type { AutoApprovePolicy } from "@jazz/core/types/tools";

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

/** The mode a conversation opens in: the one it recorded, else the configured default, else safe. */
export function startingChatMode(
  recorded: ChatApprovalMode | undefined,
  chatConfig: ChatConfig | undefined,
): ChatApprovalMode {
  return recorded ?? chatConfig?.defaultApprovalMode ?? "safe";
}
