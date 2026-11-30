const digits = /^(?:\d{1,3}(?:,\d{3})+|\d+)$/u;
const smallNumbers = new Map(
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
    .split(" ")
    .map((word, value) => [word, value] as const),
);
const tens = new Map(
  "twenty thirty forty fifty sixty seventy eighty ninety"
    .split(" ")
    .map((word, index) => [word, (index + 2) * 10] as const),
);
const operand = String.raw`(?:[\d,]+|[a-z]+(?:[ -][a-z]+)*?)`;
const subtraction = new RegExp(
  String.raw`^(?:please )?(?:use the calculator to )?calculate (${operand})(?: (pounds?|kilograms?))? (?:minus|-) (${operand})(?: (pounds?|kilograms?))?[.?!]?$`,
  "iu",
);

function underHundred(text: string): number | null {
  const small = smallNumbers.get(text);
  if (small !== undefined) return small;
  const [tensWord, onesWord, ...extra] = text.split(/[ -]/u);
  if (tensWord === undefined || extra.length !== 0) return null;
  const base = tens.get(tensWord);
  if (base === undefined) return null;
  if (onesWord === undefined) return base;
  const ones = smallNumbers.get(onesWord);
  return ones !== undefined && ones > 0 && ones < 10 ? base + ones : null;
}

function underThousand(text: string): number | null {
  const [head, tail, ...extra] = text.split(" hundred");
  if (head === undefined || extra.length !== 0) return null;
  if (tail === undefined) return underHundred(head);
  const hundreds = smallNumbers.get(head);
  if (hundreds === undefined || hundreds < 1 || hundreds > 9) return null;
  if (!tail) return hundreds * 100;
  if (!tail.startsWith(" ")) return null;
  const rest = underHundred(tail.trim().replace(/^and /u, ""));
  return rest !== null && rest > 0 ? hundreds * 100 + rest : null;
}

function wholeNumber(text: string): number | null {
  if (digits.test(text)) {
    const value = Number(text.replaceAll(",", ""));
    return Number.isSafeInteger(value) ? value : null;
  }
  const [head, tail, ...extra] = text.toLowerCase().split(" thousand");
  if (head === undefined || extra.length !== 0) return null;
  const value = underThousand(head);
  if (tail === undefined || value === null) return value;
  if (value === 0) return null;
  if (!tail) return value * 1_000;
  if (!tail.startsWith(" ")) return null;
  const rest = underThousand(tail.trim().replace(/^and /u, ""));
  return rest !== null && rest > 0 ? value * 1_000 + rest : null;
}

export function delegatedSubtraction(request: string) {
  const match = subtraction.exec(request.trim());
  if (match === null) return null;
  const [, left, leftUnit, right, rightUnit] = match;
  if (left === undefined || right === undefined) return null;
  const normalizeUnit = (unit: string) => unit.toLowerCase().replace(/s$/u, "");
  if (
    leftUnit !== undefined &&
    rightUnit !== undefined &&
    normalizeUnit(leftUnit) !== normalizeUnit(rightUnit)
  )
    return null;
  const start = wholeNumber(left);
  const removed = wholeNumber(right);
  if (start === null || removed === null) return null;
  const result = start - removed;
  const unit = leftUnit ?? rightUnit;
  if (unit === undefined) return `${result}.`;
  return `${result} ${normalizeUnit(unit)}${Math.abs(result) === 1 ? "" : "s"}.`;
}
