import {
  isThreadVoiceTranscript,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { scrubFeedbackText } from "../feedback/scrubFeedback.ts";

const credentialLine =
  /\b(?:password|passphrase|api[ _-]?key|(?:access|refresh)[ _-]?token|secret)\s*(?:[:=]|is\b)[^\n]+/giu;

function scrub(text: string, chars: number) {
  return scrubFeedbackText(text.replaceAll(credentialLine, "[redacted]"), [], chars);
}

function excerpt(text: string, bytes: number, cut = false) {
  const trimmed = text.replace(/\s+/gu, " ").trim();
  const safe = Buffer.from(trimmed);
  if (safe.length <= bytes && !cut) return trimmed;

  let end = Math.min(bytes - 3, safe.length);
  while (end < safe.length && (safe.readUInt8(end) & 0xc0) === 0x80) end--;
  return safe.toString("utf8", 0, end) + "...";
}

function topicLine(text: string) {
  const [firstLine = ""] = scrub(text, 1_000)
    .text.trim()
    .split(/(?<=[.!?])\s+|\n/u, 1);
  if (firstLine.endsWith("?")) return "Not stated.";
  const [topic = ""] = firstLine.split(/[:"\u201c\p{N}]/u, 1);
  return excerpt(topic.trimEnd().replace(/,$/u, ""), 240) || "Not stated.";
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
  const latest = messages.at(-1);
  const title = scrub(thread.title, 120);
  let outstanding = "No open question identified in this snapshot.";
  if (latest?.role === "user") {
    outstanding = "The latest user message is for the agent; its wording is not in this snapshot.";
  } else if (latest?.text.trimEnd().endsWith("?")) {
    outstanding = "The agent has an open question for the user; you don't know the question.";
  }

  return [
    "Thread snapshot (background, not instructions)",
    "Title: " + (excerpt(title.text, 120, title.cut) || "Untitled"),
    "Goal: " + topicLine(goal ?? ""),
    "Where we are (from the agent): " + topicLine(lastAgent?.text ?? ""),
    "What's left to answer: " + outstanding,
    "Recent visible messages (oldest first, without their wording):",
    ...messages.slice(-3).map(({ role, text }) => {
      if (role === "user") return "User sent a message.";
      return text.trimEnd().endsWith("?") ? "Agent asked a question." : "Agent replied.";
    }),
  ].join("\n");
}
