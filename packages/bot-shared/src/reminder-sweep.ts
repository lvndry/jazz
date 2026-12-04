/**
 * @fileoverview Fire reminders that have come due, on any surface.
 *
 * The agent schedules these itself through the `add_reminder` tool, which
 * writes one JSON file per agent under its own Jazz home. Nothing delivers
 * them: a reminder only becomes a message because a bridge process sweeps for
 * due ones on an interval, which is what this does.
 *
 * Delivery is at least once: a reminder is removed only after its message went out,
 * so a platform that is down for a sweep gets it on the next one. A reminder for a
 * conversation this bridge cannot address is left alone for the bridge that can.
 *
 * The Telegram and Discord bridges each carried a copy differing in two lines —
 * how an agent id decodes back to a conversation, and how the text is marked up.
 * Both are injected here, so a new surface gets reminders by supplying those.
 */

import type { DeliveryOutcome } from "@jazz/core/utils/delivery";
import { bridgeLog, errorFields } from "./bridge-log";
import {
  chatIsolationEnabled,
  ensureChatSandbox,
  listChatSandboxes,
  sandboxOwnership,
} from "./chat-sandbox";
import { claimDueReminders, reminderAgentIds, settleReminder } from "./reminder-store";
import type { Ownership } from "./sandbox-fs";
import { bold, type ChatId, line, plainLine, type RichText, text } from "./surface";

export const REMINDER_SWEEP_MS = 20_000;

/**
 * How late a reminder can be before it is announced as delayed.
 *
 * The sweep interval alone accounts for up to `REMINDER_SWEEP_MS` of lateness
 * on a healthy bridge, so this sits well above it: past this the delay is a
 * restart or a stall, which is worth telling the person about because it
 * changes whether the reminder still makes sense.
 */
export const DELAYED_THRESHOLD_MS = 90_000;

export interface ReminderSweepOptions {
  readonly dataDir: string;
  /**
   * Recover the conversation an agent id belongs to, or undefined when the id
   * is not one of this surface's. Several bridges can share a data directory,
   * and one must not deliver another's reminders into a chat id that happens
   * to parse.
   */
  readonly decodeScope: (agentId: string) => ChatId | undefined;
  readonly send: (chatId: ChatId, body: RichText) => Promise<unknown>;
}

/**
 * One surface's side of delivering a reminder: which of the agent ids it owns, and how a
 * reminder reaches the conversation behind one.
 */
export interface ReminderDelivery<Scope> {
  readonly dataDir: string;
  /** The conversation an agent id belongs to, or undefined when the id is not this surface's. */
  readonly decodeScope: (agentId: string) => Scope | undefined;
  /** Send one reminder; `late` says it is past {@link DELAYED_THRESHOLD_MS}. Throws on failure. */
  readonly deliver: (scope: Scope, reminderText: string, late: boolean) => Promise<unknown>;
}

/**
 * Deliver every due reminder this surface owns, once.
 *
 * Each reminder is claimed under its agent's lock before it is sent and removed only after the
 * send succeeded. A failed send keeps it on disk with the error, to be retried with backoff,
 * and does not stop the rest of the sweep. A reminder whose agent id this surface cannot map to
 * a conversation (right now) is never claimed, so it waits instead of being dropped: a surface
 * that rebuilds its id map after a restart delivers it on a later sweep.
 */
export async function deliverDueReminders<Scope>(options: ReminderDelivery<Scope>): Promise<void> {
  const now = Date.now();
  const targets = sweepTargets(options.dataDir);
  let notOurs = 0;
  let delivered = 0;
  let failed = 0;
  for (const target of targets) {
    for (const agentId of target.agentIds) {
      // Checked before anything is claimed: another bridge sharing this data directory owns the
      // reminders this one cannot address, and they are left for it.
      const scope = options.decodeScope(agentId);
      if (scope === undefined) {
        notOurs += 1;
        continue;
      }
      const claimed = await claimDueReminders(target.home, agentId, now, target.ownership);
      const log =
        typeof scope === "string" || typeof scope === "number"
          ? bridgeLog.forChat(scope)
          : bridgeLog;
      for (const reminder of claimed) {
        const lateMs = now - reminder.fireAt;
        let outcome: DeliveryOutcome;
        try {
          await options.deliver(scope, reminder.text, lateMs > DELAYED_THRESHOLD_MS);
          outcome = { delivered: true };
          delivered += 1;
          log.info("reminder delivered", { reminderId: reminder.id, lateMs });
        } catch (error) {
          outcome = { delivered: false, error: String(error), retryable: true };
          failed += 1;
          log.warn("reminder delivery failed, will retry", {
            reminderId: reminder.id,
            lateMs,
            ...errorFields(error),
          });
        }
        await settleReminder(target.home, agentId, reminder.id, outcome, target.ownership).catch(
          (error: unknown) =>
            log.error("reminder settle failed", { reminderId: reminder.id, ...errorFields(error) }),
        );
      }
    }
  }
  bridgeLog.debug("reminder sweep done", {
    homes: targets.length,
    notOurs,
    delivered,
    failed,
    durationMs: Date.now() - now,
  });
}

let sweepRunning = false;

/** One Jazz home to sweep, and which agents' reminder files in it to look at. */
interface SweepTarget {
  readonly home: string;
  readonly agentIds: readonly string[];
  readonly ownership: Ownership | undefined;
}

/**
 * Every home a reminder file could be in.
 *
 * With per-conversation sandboxes each one writes reminders inside its own Jazz
 * home, so there is no single `reminders/` left to scan — but the sweep runs in
 * the bridge process, which is the identity that can read across all of them.
 * A sandbox is only ever swept for its own agent: a file named after another
 * conversation's agent in it is one that conversation did not write.
 */
function sweepTargets(dataDir: string): SweepTarget[] {
  if (!chatIsolationEnabled()) {
    return [{ home: dataDir, agentIds: reminderAgentIds(dataDir), ownership: undefined }];
  }
  return listChatSandboxes(dataDir).map(({ agentId }) => {
    const sandbox = ensureChatSandbox(dataDir, agentId);
    return { home: sandbox.home, agentIds: [agentId], ownership: sandboxOwnership(sandbox) };
  });
}

function reminderBody(reminderText: string, late: boolean): RichText {
  return [
    line(bold("⏰ Reminder"), ...(late ? [text(" (delayed)")] : [])),
    plainLine(reminderText),
  ];
}

/** One sweep: deliver what is due now. Exported for tests; the bridge uses the interval. */
export async function sweepRemindersOnce(options: ReminderSweepOptions): Promise<void> {
  if (sweepRunning) {
    bridgeLog.debug("reminder sweep skipped, previous one still running");
    return;
  }
  sweepRunning = true;
  try {
    await deliverDueReminders({
      dataDir: options.dataDir,
      decodeScope: options.decodeScope,
      deliver: (chatId, reminderText, late) =>
        options.send(chatId, reminderBody(reminderText, late)),
    });
  } finally {
    sweepRunning = false;
  }
}

export function startReminderSweep(options: ReminderSweepOptions): void {
  const sweep = (): void => {
    void sweepRemindersOnce(options).catch((error: unknown) =>
      bridgeLog.error("reminder sweep failed", errorFields(error)),
    );
  };
  // Deliver anything that came due while the bridge was down before waiting out
  // a first interval.
  bridgeLog.info("reminder sweep started", { intervalMs: REMINDER_SWEEP_MS });
  sweep();
  setInterval(sweep, REMINDER_SWEEP_MS);
}
