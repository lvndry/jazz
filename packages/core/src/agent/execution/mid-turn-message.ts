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
    "The user sent this while you were working on their earlier request. Answer both: finish the earlier request and address this message. When this message changes or cancels the earlier request, follow this message.",
  ].join("\n");
}
