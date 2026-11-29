const unsignedInteger = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)`;
const subtraction = new RegExp(
  String.raw`^Calculate (${unsignedInteger})(?: (pounds?|kilograms?))? (?:minus|-) (${unsignedInteger})(?: (pounds?|kilograms?))?[.?!]?$`,
  "iu",
);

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
  const start = Number(left.replaceAll(",", ""));
  const removed = Number(right.replaceAll(",", ""));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(removed)) return null;
  const result = start - removed;
  const unit = leftUnit ?? rightUnit;
  if (unit === undefined) return `${result}.`;
  return `${result} ${normalizeUnit(unit)}${Math.abs(result) === 1 ? "" : "s"}.`;
}
