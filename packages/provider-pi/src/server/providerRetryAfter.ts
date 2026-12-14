/**
 * Milliseconds the provider asked to wait, from Retry-After style headers. Pi keeps only an
 * error's text, so T3's Pi extension reads the headers from the raw response (an HTTP error)
 * or the raw stream event (a proxy that streams an upstream error inside an HTTP 200). Runs
 * inside the extension too, so it must stay self-contained.
 */
export function providerRetryAfterMs(source: unknown, nowMs: number): number | null {
  const record = (value: unknown): Record<string, unknown> | null =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const root = record(source);
  if (root === null) return null;
  const candidates = [
    root,
    record(root.headers),
    record(record(root.error)?.headers),
    record(record(record(root.response)?.error)?.headers),
  ];
  for (const headers of candidates) {
    if (headers === null) continue;
    const read = (name: string) => {
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === name && (typeof value === "string" || typeof value === "number"))
          return String(value).trim();
      }
      return undefined;
    };
    const milliseconds = read("retry-after-ms");
    if (milliseconds !== undefined && /^\d+(?:\.\d+)?$/.test(milliseconds)) {
      return Math.ceil(Number(milliseconds));
    }
    const value = read("retry-after");
    if (value === undefined) continue;
    if (/^\d+(?:\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
    const at = Date.parse(value);
    if (Number.isFinite(at)) return Math.max(0, at - nowMs);
  }
  return null;
}
