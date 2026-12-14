import { expect, it } from "vite-plus/test";
import { numericCardKey, spokenNumber } from "./VoiceTutorCheck.ts";

// Recorded calls: the learner restates the sum before the answer, and the voice transcribes words.
it("reads the learner's proposed number after the last equals-like word", () => {
  expect(
    spokenNumber("Two thousand two hundred minus nine hundred pounds is one thousand one hundred"),
  ).toBe(1_100);
  expect(spokenNumber("I think it leaves 1,300 pounds")).toBe(1_300);
  expect(spokenNumber("um, is it thirteen hundred?")).toBe(1_300);
  expect(spokenNumber("is it twelve or thirteen hundred")).toBeNull();
  expect(spokenNumber("what does CG mean")).toBeNull();
});

it("keys only cards whose answer is one number", () => {
  const card = (answer: string) =>
    [
      "Question: How much weight remains after unloading 900 pounds from 2,200?",
      `Answer: ${answer}`,
      "Mistake: Subtracted 1,000 => Not quite. Did you take away too much?",
      "Explanation: Subtract 900, not 1,000.",
    ].join("\n");
  expect(numericCardKey(card("1,300 pounds"))).toEqual({
    question: "How much weight remains after unloading 900 pounds from 2,200?",
    value: 1_300,
  });
  expect(numericCardKey(card("Move the fuel forward"))).toBeNull();
});
