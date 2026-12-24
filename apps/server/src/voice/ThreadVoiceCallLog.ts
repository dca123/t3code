import type { ThreadVoiceLogInput } from "@t3tools/contracts/threadVoice";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { scrubFeedback } from "@t3tools/shared/telemetryScrub";

const maxLogBytes = 512 * 1024;
const maxFrameBytes = 8 * 1024;
const toText = new TextDecoder();
const FrameContent = Schema.Struct({
  type: Schema.String,
  text: Schema.optionalKey(Schema.String),
});
const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      event_id: Schema.optionalKey(Schema.String),
      delegation_item_id: Schema.optionalKey(Schema.String),
      delegation_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      channel: Schema.optionalKey(Schema.String),
      content: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(FrameContent)])),
      item: Schema.optionalKey(
        Schema.Struct({
          id: Schema.optionalKey(Schema.String),
          text: Schema.optionalKey(Schema.String),
          target: Schema.optionalKey(Schema.String),
          content: Schema.optionalKey(Schema.Array(FrameContent)),
        }),
      ),
      turn: Schema.optionalKey(
        Schema.Struct({
          id: Schema.String,
          role: Schema.Literals(["user", "assistant"]),
          transcript: Schema.String,
        }),
      ),
      error: Schema.optionalKey(
        Schema.Struct({
          code: Schema.optionalKey(Schema.String),
          type: Schema.optionalKey(Schema.String),
          param: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
);

function safeText(text: string) {
  return scrubFeedback(
    text
      .replace(/(?:^|\n)v=0\r?\n[\s\S]*/gu, "[redacted SDP]")
      .replace(
        /\b(?:authorization|cookie|password|passphrase|api[ _-]?key|(?:access|refresh)[ _-]?token|secret)\s*(?:[:=]|is\b)[^\n]+/giu,
        "[redacted]",
      ),
    [],
    maxFrameBytes,
  );
}

const label = (text: string) => (/^[\w.-]{1,80}$/u.test(text) ? text : "[redacted]");

function redactFrame(frame: string | Uint8Array) {
  const decoded = decodeFrame(typeof frame === "string" ? frame : toText.decode(frame));
  if (decoded._tag === "None") return { type: "unparsed" };
  const { type, event_id, delegation_item_id, delegation_id, channel, content, item, turn, error } =
    decoded.value;
  const identity = {
    type: label(type),
    event_id: event_id === undefined ? undefined : label(event_id),
    delegation_item_id: delegation_item_id === undefined ? undefined : label(delegation_item_id),
    delegation_id: delegation_id == null ? delegation_id : label(delegation_id),
    channel: channel === undefined ? undefined : label(channel),
  };
  const textParts = (parts: ReadonlyArray<typeof FrameContent.Type>) =>
    parts
      .filter((part) => part.type === "input_text" || part.type === "output_text")
      .map(({ type, text }) => ({ type, text: text === undefined ? undefined : safeText(text) }));
  switch (type) {
    case "delegation.created":
      return {
        ...identity,
        item: item && {
          id: item.id === undefined ? undefined : label(item.id),
          target: item.target === undefined ? undefined : label(item.target),
          content: item.content === undefined ? undefined : textParts(item.content),
        },
      };
    case "input_transcript.added":
    case "output_transcript.added":
      return {
        ...identity,
        item: item?.text === undefined ? undefined : { text: safeText(item.text) },
      };
    case "turn.done":
      return {
        ...identity,
        turn: turn && { ...turn, id: label(turn.id), transcript: safeText(turn.transcript) },
      };
    case "delegation.context.append":
    case "session.context.append":
    case "session.thinking.append":
    case "session.commentary.append":
    case "session.instructions.append":
      return {
        ...identity,
        content: Array.isArray(content)
          ? textParts(content)
          : typeof content === "string"
            ? safeText(content)
            : undefined,
      };
    case "error":
      return {
        ...identity,
        error: error && {
          code: error.code === undefined ? undefined : label(error.code),
          type: error.type === undefined ? undefined : label(error.type),
          param: error.param == null ? error.param : label(error.param),
        },
      };
    default:
      return identity;
  }
}

type LogInput = typeof ThreadVoiceLogInput.Type;
type LogRecord =
  | { readonly direction: "received" | "sent"; readonly frame: string | Uint8Array }
  | { readonly direction: "local"; readonly event: "created" | "connected" | "tutor-correction" }
  | { readonly direction: "local"; readonly event: "card-sent"; readonly cardId: string };

function encodeLogRecord(at: string, record: LogRecord) {
  if (record.direction === "local") return JSON.stringify({ at, ...record });
  const { direction } = record;
  const frame = redactFrame(record.frame);
  const entry = JSON.stringify({ at, direction, frame });
  return Buffer.byteLength(entry) <= maxFrameBytes
    ? entry
    : JSON.stringify({ at, direction, frame: { type: frame.type, truncated: true } });
}

const logLimitReached = (at: string) =>
  JSON.stringify({ at, direction: "local", event: "log-limit-reached" });

export class ThreadVoiceCallLog extends Context.Service<
  ThreadVoiceCallLog,
  {
    readonly open: (
      input: LogInput,
    ) => Effect.Effect<(record: LogRecord) => Effect.Effect<void>, SqlError.SqlError>;
    readonly read: (input: LogInput) => Effect.Effect<string | null, SqlError.SqlError>;
  }
>()("t3/voice/ThreadVoiceCallLog") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const open = Effect.fn("ThreadVoiceCallLog.open")(function* ({ threadId, callId }: LogInput) {
    let ordinal = 0;
    let bytes = 0;
    let full = false;
    const insert = Effect.fn("ThreadVoiceCallLog.insert")(function* (record: LogRecord) {
      if (full) return;
      const at = DateTime.formatIso(yield* DateTime.now);
      let entry = encodeLogRecord(at, record);
      bytes += Buffer.byteLength(entry) + 1;
      if (bytes > maxLogBytes - 128) {
        full = true;
        entry = logLimitReached(at);
      }
      yield* sql`
        INSERT INTO thread_voice_call_frames (thread_id, call_id, ordinal, entry)
        SELECT ${threadId}, ${callId}, ${ordinal++}, ${entry}
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} AND deleted_at IS NULL
      `;
    });
    yield* insert({ direction: "local", event: "created" });
    return (record: LogRecord) =>
      insert(record).pipe(
        Effect.catch(() => Effect.logWarning("Could not save a thread voice call frame")),
      );
  });
  const read = Effect.fn("ThreadVoiceCallLog.read")(function* ({ threadId, callId }: LogInput) {
    const rows = yield* sql<{ readonly entry: string }>`
      SELECT entry FROM thread_voice_call_frames
      WHERE thread_id = ${threadId} AND call_id = ${callId} ORDER BY ordinal
    `;
    return rows.length === 0 ? null : rows.map(({ entry }) => entry).join("\n") + "\n";
  });
  return ThreadVoiceCallLog.of({ open, read });
});

export const layer = Layer.effect(ThreadVoiceCallLog, make);
