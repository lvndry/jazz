import type { ChatMessage } from "@/core/types/message";

/**
 * The model-facing form of a message the user sent while a run was working, delivered at its
 * next step. Raw, it lands after the tool results as a second user message, and models answer
 * only the newest one: a question still being researched gets dropped with no reply. The
 * wording keeps the earlier request open alongside the new one.
 *
 * Only the model reads this. The person's own words stay in the message's memory source,
 * which transcripts and memory quotes read.
 */
export function frameMidTurnUserMessage(message: string): string {
  return [
    "[MESSAGE FROM THE USER WHILE YOU WORK]",
    message,
    "",
    "Sent while you worked on their earlier request. Answer both, unless this changes or cancels that request.",
  ].join("\n");
}

/**
 * A user message's content with the mid-turn wording swapped back for the words the person
 * typed. Whatever the host delivered alongside them, such as a finished background task or an
 * attachment note, is kept.
 */
export function withoutMidTurnFrame(
  message: Pick<ChatMessage, "content" | "memorySource">,
): string {
  const typed = message.memorySource?.text;
  if (typed === undefined) {
    return message.content;
  }
  return message.content.replace(frameMidTurnUserMessage(typed), () => typed);
}
