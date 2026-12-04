import { logInfo } from "@jazz/adapters/logger";
import { store } from "./store";

/** The key that asked the running turn to stop. */
export type InterruptTrigger = "ctrl+c" | "double-esc" | "ctrl+enter";

/** Which of the two interactive interfaces took the key. */
export type InterruptRenderer = "ink" | "fullscreen";

/**
 * Stop the running turn and record in jazz.log which key stopped it, in which interface, and
 * for which conversation. The run's own interrupted-batch placeholders do not say what caused
 * them; this line does, and `queuedMessages` says whether the stop was sending queued text in.
 */
export function interruptRun(
  interrupt: () => void,
  trigger: InterruptTrigger,
  renderer: InterruptRenderer,
): void {
  const conversation = store.getCurrentConversationSnapshot();
  logInfo("Run interrupt requested", {
    trigger,
    renderer,
    agentId: conversation?.agentId ?? null,
    conversationId: conversation?.conversationId ?? null,
    queuedMessages: store.getMessageQueueSnapshot().length,
  });
  interrupt();
}
