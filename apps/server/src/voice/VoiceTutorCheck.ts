import * as Schema from "effect/Schema";

const words = new Map([
  ..."zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
    .split(" ")
    .map((word, value) => [word, value] as const),
  ..."twenty thirty forty fifty sixty seventy eighty ninety"
    .split(" ")
    .map((word, index) => [word, 20 + index * 10] as const),
]);
const numberWords = [...words.keys(), "hundred", "thousand"].join("|");
const quantityPattern = new RegExp(
  `(?<![\\w.,])[-+]?(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\\.[0-9]+)?(?!\\w)|\\b(?:${numberWords})(?:(?:[ -]| and )(?:${numberWords}))*\\b`,
  "gi",
);

/** The one number a learner proposed, read after a final "is", "equals" or "leaves". */
export function spokenNumber(transcript: string) {
  const answer =
    transcript
      .toLowerCase()
      .split(/\b(?:is|equals|leaves)\b/u)
      .at(-1) ?? "";
  const values = Array.from(answer.matchAll(quantityPattern));
  const match = values[0];
  if (values.length !== 1 || match === undefined) return null;
  const text = match[0];
  if (/\d/.test(text)) return Number(text.replaceAll(",", ""));
  let total = 0;
  let group = 0;
  for (const word of text.split(/[ -]/u)) {
    if (word === "thousand") {
      total += group * 1_000;
      group = 0;
    } else if (word === "hundred") {
      group *= 100;
    } else {
      group += words.get(word) ?? 0;
    }
  }
  return total + group;
}

/** A lesson card's question and numeric answer, when its answer is a single number. */
export function numericCardKey(card: string) {
  const question = /^Question:\s*(.+)$/mu.exec(card)?.[1]?.trim();
  const answer = /^Answer:\s*(.+)$/mu.exec(card)?.[1];
  const value = answer === undefined ? null : spokenNumber(answer);
  return question === undefined || value === null ? null : { question, value };
}

const booleanQuestion = (question: string, yes: string, no: string) => ({
  type: "noul",
  instructions: { question },
  criteria: { true: yes, false: no },
});
const questions = {
  accepts: booleanQuestion(
    "Does the reply tell the learner their proposed numeric answer is correct?",
    "Endorses the answer, even if it then says a different number.",
    "Rejects, questions or does not judge the proposed answer.",
  ),
  rejects: booleanQuestion(
    "Does the reply tell the learner their proposed numeric answer is incorrect?",
    "Says it is wrong, not quite right, or asks them to recheck it.",
    "Accepts, acknowledges or does not judge the proposed answer.",
  ),
};
const decodeVerdict = Schema.decodeUnknownOption(
  Schema.Struct({
    answers: Schema.Struct({
      accepts: Schema.Struct({ noul: Schema.Number }),
      rejects: Schema.Struct({ noul: Schema.Number }),
    }),
  }),
);
const contradictionConfidence = 0.7;

// oxlint-disable-next-line effecttsgo/global-fetch -- Keep the classifier key out of HTTP instrumentation.
const requestVerdict = (init: RequestInit) => fetch("https://api.typesafe.ai/v1/systemone", init);

/**
 * Asks the classifier whether the voice judged the learner's numeric answer the wrong way. The
 * correction keeps the Socratic rule: a wrongly accepted answer is withdrawn without revealing
 * the key, and a wrongly rejected answer is confirmed.
 */
export async function checkReply(input: {
  readonly key: string;
  readonly question: string;
  readonly correct: boolean;
  readonly learner: string;
  readonly value: number;
  readonly reply: string;
  readonly signal: AbortSignal;
}) {
  const response = await requestVerdict({
    method: "POST",
    redirect: "error",
    signal: input.signal,
    headers: { authorization: `Bearer ${input.key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "jev-1.14.0",
      state: { lesson_open_question: input.question, user_said: input.learner, reply: input.reply },
      questions,
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { type: "unavailable" } as const;
  }
  const verdict = decodeVerdict(await response.json());
  if (verdict._tag === "None") return { type: "unavailable" } as const;
  const { accepts, rejects } = verdict.value.answers;
  if (input.correct && rejects.noul >= contradictionConfidence)
    return {
      type: "correction",
      text: `Sorry, I misspoke. ${input.value.toLocaleString("en-US")} is correct.`,
    } as const;
  if (!input.correct && accepts.noul >= contradictionConfidence)
    return { type: "correction", text: "Sorry, I misspoke. That's not quite right." } as const;
  return { type: "no-correction" } as const;
}
