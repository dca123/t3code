import { expect, it } from "vite-plus/test";
import { delegatedSubtraction } from "./VoiceCalculator.ts";

it.each([
  ["Calculate 2,200 pounds minus 900 pounds", "1300 pounds."],
  ["Calculate 8 minus 9 kilograms", "-1 kilogram."],
  ["Calculate 8 - 3", "5."],
  ["Calculate 8 pounds minus 3 kilograms", null],
  ["Calculate 8 minus 3.5", null],
  ["Calculate 9007199254740992 minus 1", null],
  ["Judge whether 8 minus 3 equals 2", null],
])("resolves only supported explicit subtraction requests: %s", (request, answer) => {
  expect(delegatedSubtraction(request)).toBe(answer);
});
