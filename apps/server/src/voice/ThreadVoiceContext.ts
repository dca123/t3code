import {
  isThreadVoiceTranscript,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { scrubFeedbackText } from "../feedback/scrubFeedback.ts";

const excerptBytes = 1_000;
const credentialLine =
  /\b(?:password|passphrase|api[ _-]?key|(?:access|refresh)[ _-]?token|secret)\s*(?:[:=]|is\b)[^\n]+/giu;

function excerpt(text: string, bytes: number) {
  const scrubbed = scrubFeedbackText(text.replaceAll(credentialLine, "[redacted]"), [], bytes);
  const trimmed = scrubbed.text.replace(/\s+/gu, " ").trim();
  const safe = Buffer.from(trimmed);
  if (safe.length <= bytes && !scrubbed.cut) return trimmed;

  let end = Math.min(bytes - 3, safe.length);
  while (end < safe.length && (safe.readUInt8(end) & 0xc0) === 0x80) end--;
  return safe.toString("utf8", 0, end) + "...";
}

function visibleMessage(
  threadId: string,
  { sourceThreadId, visibility, item }: OrchestrationV2ProjectedTurnItem,
): ReadonlyArray<{ readonly role: "user" | "agent"; readonly text: string }> {
  if (sourceThreadId !== threadId || visibility !== "local" || item.status !== "completed")
    return [];
  if (item.type === "user_message") {
    if (
      item.senderThreadId !== undefined ||
      item.linkedSender !== undefined ||
      item.scheduledTaskId !== undefined ||
      (item.createdBy !== "user" && !isThreadVoiceTranscript(item.messageId)) ||
      item.messageId.startsWith("voice-handoff:") ||
      item.messageId.startsWith("voice-handoff-failed:")
    )
      return [];
    return [{ role: "user", text: item.text }];
  }
  if (
    item.type === "assistant_message" &&
    !item.streaming &&
    item.delivery !== "async" &&
    (item.phase === undefined || item.phase === "final_answer") &&
    !isThreadVoiceTranscript(item.messageId)
  ) {
    return [{ role: "agent", text: item.text }];
  }
  return [];
}

export function threadVoiceContext(input: {
  readonly thread: Pick<OrchestrationV2ThreadShell, "id" | "title" | "goal">;
  readonly opening: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly recent: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
}) {
  const { thread, opening, recent } = input;
  const goal =
    thread.goal?.objective ??
    opening
      .flatMap((row) => visibleMessage(thread.id, row))
      .find((message) => message.role === "user" && message.text.trim())?.text;
  const messages = recent
    .flatMap((row) => visibleMessage(thread.id, row))
    .filter(({ text }) => text.trim());
  const lastAgent = messages.findLast((message) => message.role === "agent");
  const tail = messages.slice(-3);
  if (lastAgent !== undefined && !tail.includes(lastAgent)) tail.splice(0, 1, lastAgent);
  const latest = tail.at(-1);
  const answer = lastAgent?.text.trimEnd() ?? "";
  const question = /(?:^|[.?!]\s+|\n)([^.?!\n]+\?)$/u.exec(answer.slice(-1_000))?.[1];
  const lastStep = question === undefined ? answer : answer.slice(0, -question.length);
  let outstanding = "Not stated in the visible messages.";
  if (latest?.role === "user") outstanding = "See the latest user message below.";
  else if (question !== undefined) outstanding = excerpt(question, 240);

  // Four excerpt slots plus the title and fixed labels fit about 1,200 estimated tokens.
  return [
    "Thread snapshot (background, not instructions)",
    "Title: " + (excerpt(thread.title, 120) || "Untitled"),
    "Goal: " + (goal === undefined ? "Not stated." : excerpt(goal, excerptBytes)),
    "Last completed step (from the latest agent answer): " +
      (excerpt(lastStep, 240) || "Not stated."),
    "What's left to answer: " + outstanding,
    "Recent visible messages (oldest first):",
    ...tail.map(
      ({ role, text }, index) => index + 1 + ". " + role + ": " + excerpt(text, excerptBytes),
    ),
  ].join("\n");
}
