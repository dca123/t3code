import { expect, it } from "vite-plus/test";
import { authorLessonCard, lessonCardAppend, splitLessonCard } from "./LessonCards.ts";

// The voice ignored a prompt-level "Not quite" rule but read card questions almost verbatim.
it("asks the agent to open each narrower question with Not quite", () => {
  expect(authorLessonCard).toMatch(/Mistake: [^\n]*=> Not quite\./);
  expect(authorLessonCard).toMatch(/Start each one with "Not quite\."/);
});

it("keeps the answer key out of every streamed prefix and the completed reply", () => {
  const question = "How many apples are left if you remove three from five?";
  const card = [
    `Question: ${question}`,
    "Answer: Two apples",
    "Mistake: They added the apples => If you take one away, are there more or fewer apples?",
    "Mistake: They removed two => How many apples did you take away?",
    "Explanation: Remove three, not two, then count the apples left.",
  ].join("\n");
  const reply = `${question}\n\n<t3_lesson_card>\n${card}\n</t3_lesson_card>`;

  for (let length = question.length; length <= reply.length; length++) {
    const result = splitLessonCard(reply.slice(0, length), true);
    expect(result.visible.trimEnd()).toBe(question);
    expect(result.card).toBeNull();
  }
  expect(splitLessonCard(reply, false)).toEqual({ visible: question, card });
  expect(splitLessonCard(reply.replace("Answer: Two apples", "Answer:"), false)).toEqual({
    visible: question,
    card: null,
  });

  expect(JSON.parse(lessonCardAppend(card))).toEqual({
    type: "session.context.append",
    channel: "developer",
    content: [{ type: "input_text", text: `Private lesson card (silent reference):\n${card}` }],
  });
});
