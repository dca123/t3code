import type { ThreadId, TurnItemId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { scrubFeedbackText } from "../feedback/scrubFeedback.ts";

const open = "<t3_lesson_card>";
const close = "</t3_lesson_card>";
const fields = ["Question", "Answer", "Working", "Mistake and hint", "Next"];
const maxCardBytes = 460;

export const authorLessonCard =
  "When your final reply introduces a new practice exercise, write the visible reply first, " +
  "then append a private lesson card for the voice tutor. Put " +
  open +
  " on its own line, " +
  "then these five labeled lines: " +
  fields.join(", ") +
  ". End with " +
  close +
  ". " +
  "Keep the card under 420 UTF-8 bytes. Give the exact accepted answer with units, " +
  "the working, one likely error with a specific hint, and the next teaching step. " +
  "Check that the answer and working agree. Do not mention the card in the visible reply. " +
  "Do not append a card if you are not introducing a new exercise.";

export function splitLessonCard(text: string, streaming: boolean) {
  const start = text.indexOf(open);
  if (start >= 0) {
    const visible = text.slice(0, start).trimEnd();
    const tail = text.slice(start + open.length).trim();
    if (streaming || !tail.endsWith(close)) return { visible, card: null };
    const body = tail.slice(0, -close.length).trim();
    const raw = body.split("\n");
    if (
      Buffer.byteLength(body) > maxCardBytes ||
      raw.length !== fields.length ||
      !fields.every((field, index) => {
        const value = raw[index];
        return (
          value !== undefined &&
          value.startsWith(`${field}:`) &&
          value.slice(field.length + 1).trim()
        );
      })
    )
      return { visible, card: null };
    const safe = scrubFeedbackText(body, [], maxCardBytes);
    return { visible, card: safe.cut ? null : safe.text };
  }

  if (streaming) {
    for (let size = open.length - 1; size > 0; size--) {
      if (text.endsWith(open.slice(0, size))) return { visible: text.slice(0, -size), card: null };
    }
  }
  return { visible: text, card: null };
}

function makeCards() {
  const cards = new Map<string, string>();
  const key = (threadId: ThreadId, itemId: TurnItemId) => JSON.stringify([threadId, itemId]);
  return {
    get: (threadId: ThreadId, itemId: TurnItemId) => cards.get(key(threadId, itemId)) ?? null,
    put: (threadId: ThreadId, itemId: TurnItemId, card: string) => {
      cards.set(key(threadId, itemId), card);
      if (cards.size > 256) {
        const oldest = cards.keys().next();
        if (!oldest.done) cards.delete(oldest.value);
      }
    },
  };
}

export const LessonCards = Context.Reference<ReturnType<typeof makeCards> | null>(
  "t3/voice/LessonCards",
  { defaultValue: () => null },
);

export const layer = Layer.effect(
  LessonCards,
  Config.Boolean("T3CODE_EXPERIMENTAL_THREAD_VOICE").pipe(
    Config.withDefault(false),
    Effect.match({ onFailure: () => null, onSuccess: (enabled) => (enabled ? makeCards() : null) }),
  ),
);

export const lessonCardContext = (card: string) =>
  "Private lesson card (current exercise):\n" + card;

export const lessonCardAppend = (card: string) =>
  JSON.stringify({
    type: "session.context.append",
    channel: "commentary",
    content: [{ type: "input_text", text: lessonCardContext(card) }],
  });
