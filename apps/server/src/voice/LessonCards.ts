import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { scrubFeedbackText } from "@t3tools/shared/telemetryScrub";

const open = "<t3_lesson_card>";
const close = "</t3_lesson_card>";
const maxCardBytes = 900;

const lessonCardFormat =
  "Put " +
  open +
  " on its own line, " +
  "then one line each labeled Question: and Answer:. Then add 1-3 lines formatted " +
  "Mistake: likely wrong answer or reasoning => Not quite. one concrete, narrower question? " +
  "Finish with Explanation: a short explanation to use only after repeated misses, then " +
  close +
  ". " +
  "Keep the card under 900 UTF-8 bytes. Include units in the verified answer. " +
  "Each narrower question should expose the mistake without giving away the final answer. " +
  'Start each one with "Not quite." so the learner hears that the answer was wrong.';

export const authorLessonCard =
  "When your final reply introduces a new practice exercise, write the visible reply first, " +
  "then append a private lesson card for the voice tutor. " +
  lessonCardFormat +
  " " +
  "Do not mention the card in the visible reply. " +
  "Do not append a card if you are not introducing a new exercise.";

export const requestLessonCard = (question: string) =>
  "A voice call just started. Prepare a private lesson card for the open question from your latest reply. " +
  "Use the earlier lesson context to verify the answer and give concrete guidance for wrong attempts. " +
  "Reply with only the private card, without a visible reply or a new question. " +
  lessonCardFormat +
  `\n\nThe open question is: ${question}`;

export function splitLessonCard(text: string, streaming: boolean) {
  const start = text.indexOf(open);
  if (start >= 0) {
    const visible = text.slice(0, start).trimEnd();
    const tail = text.slice(start + open.length).trim();
    if (streaming || !tail.endsWith(close)) return { visible, card: null };
    const body = tail.slice(0, -close.length).trim();
    const [question, answer, ...guidance] = body.split(/\r?\n/u);
    const explanation = guidance.pop();
    if (
      Buffer.byteLength(body) > maxCardBytes ||
      !/^Question:\s*\S/u.test(question ?? "") ||
      !/^Answer:\s*\S/u.test(answer ?? "") ||
      !/^Explanation:\s*\S/u.test(explanation ?? "") ||
      guidance.length < 1 ||
      guidance.length > 3 ||
      !guidance.every((line) => /^Mistake:\s*[^=]+=>\s*[^?\s][^?]*\?\s*$/u.test(line))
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

export const lessonCardAppend = (card: string) =>
  JSON.stringify({
    type: "session.context.append",
    channel: "developer",
    content: [{ type: "input_text", text: "Private lesson card (silent reference):\n" + card }],
  });
