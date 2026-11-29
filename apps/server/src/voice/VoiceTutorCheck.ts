import * as Schema from "effect/Schema";

const AnswerKey = Schema.Struct({
  question: Schema.String,
  value: Schema.Number,
  unit: Schema.String,
});
export const decodeAnswerKey = Schema.decodeUnknownOption(Schema.fromJsonString(AnswerKey));
type AnswerKey = typeof AnswerKey.Type;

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

export function learnerNumber(transcript: string) {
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

// @effect-diagnostics-next-line globalFetch:off - Keep the experiment's key out of HTTP instrumentation.
const requestVerdict = (init: RequestInit) => fetch("https://api.typesafe.ai/v1/systemone", init);

export async function checkReply(input: {
  readonly key: string;
  readonly answer: AnswerKey;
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
      state: {
        lesson_open_question: input.answer.question,
        user_said: input.learner,
        reply: input.reply,
      },
      questions,
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { type: "unavailable" } as const;
  }
  const verdict = decodeVerdict(await response.json());
  if (verdict._tag === "None") return { type: "unavailable" } as const;
  const correct = input.value === input.answer.value;
  const contradicted = correct
    ? verdict.value.answers.rejects.noul >= 0.7
    : verdict.value.answers.accepts.noul >= 0.7;
  if (!contradicted) return { type: "no-correction" } as const;
  return {
    type: "correction",
    text: `Sorry, I misspoke. The result is ${input.answer.value.toLocaleString("en-US")} ${input.answer.unit}.`,
  } as const;
}
