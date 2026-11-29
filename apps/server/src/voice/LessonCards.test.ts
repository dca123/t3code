import { expect, it } from "vite-plus/test";
import { lessonCardAppend, splitLessonCard } from "./LessonCards.ts";

it("keeps the answer key out of every streamed prefix and the completed reply", () => {
  const question = "How many apples are left if you remove three from five?";
  const card = [
    `Question: ${question}`,
    "Answer: Two apples",
    "Working: Five minus three is two.",
    "Mistake and hint: If they added, count what's left after removing three.",
    "Next: Ask the learner to explain how they counted.",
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
    channel: "commentary",
    content: [{ type: "input_text", text: `Private lesson card (current exercise):\n${card}` }],
  });
});
