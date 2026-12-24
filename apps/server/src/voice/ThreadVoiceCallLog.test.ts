import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ThreadVoiceCallLog from "./ThreadVoiceCallLog.ts";

const input = { threadId: ThreadId.make("lesson"), callId: "e1be9dfd-3b3e-4fc5-b76b-a5587255976f" };
const store = Layer.provideMerge(ThreadVoiceCallLog.layer, Sqlite.layerMemory);

const seedThread = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${input.threadId}, 'project', 'Lesson', 'pi', 'full-access', 'default', '', '', '{}')`;
  return sql;
});

it.effect("keeps frame order and card attribution without copying audio, SDP, or credentials", () =>
  Effect.gen(function* () {
    yield* seedThread();
    const logs = yield* ThreadVoiceCallLog.ThreadVoiceCallLog;
    const log = yield* logs.open(input);
    yield* log({
      direction: "received",
      frame:
        '{"type":"input_transcript.added","item":{"text":"What comes next?"},"sdp":"do-not-copy-sdp","authorization":"do-not-copy-token"}',
    });
    yield* log({
      direction: "received",
      frame: '{"type":"input_audio_buffer.append","audio":"do-not-copy-audio"}',
    });
    yield* log({
      direction: "sent",
      frame:
        '{"type":"session.context.append","event_id":"card-1","channel":"developer","content":[{"type":"input_text","text":"Answer: 42\\nPassword: do-not-copy-password"}]}',
    });
    yield* log({ direction: "local", event: "card-sent", cardId: "exercise-1" });
    yield* log({
      direction: "received",
      frame: '{"type":"session.context.appended","event_id":"card-1"}',
    });
    yield* logs.read(input).pipe(
      Effect.map((text) => {
        expect(text).not.toContain("do-not-copy-");
        expect(text).toMatch(/"at":"\d{4}-\d{2}-\d{2}T[^"\n]+Z"/);
        const lines = text
          ?.trim()
          .split("\n")
          .map((line) => {
            const { at: _, ...record } = JSON.parse(line);
            return record;
          });
        expect(lines).toEqual([
          { direction: "local", event: "created" },
          {
            direction: "received",
            frame: { type: "input_transcript.added", item: { text: "What comes next?" } },
          },
          { direction: "received", frame: { type: "input_audio_buffer.append" } },
          {
            direction: "sent",
            frame: {
              type: "session.context.append",
              event_id: "card-1",
              channel: "developer",
              content: [{ type: "input_text", text: "Answer: 42\n[redacted]" }],
            },
          },
          { direction: "local", event: "card-sent", cardId: "exercise-1" },
          {
            direction: "received",
            frame: { type: "session.context.appended", event_id: "card-1" },
          },
        ]);
      }),
    );
  }).pipe(Effect.provide(store)),
);

it.effect(
  "caps the call log and prevents an in-flight writer from restoring it after deletion",
  () =>
    Effect.gen(function* () {
      const sql = yield* seedThread();
      const logs = yield* ThreadVoiceCallLog.ThreadVoiceCallLog;
      const log = yield* logs.open(input);
      const frame = JSON.stringify({
        type: "output_transcript.added",
        item: { text: "x".repeat(7_500) },
      });
      for (let n = 0; n < 75; n++) yield* log({ direction: "received", frame });
      const text = yield* logs.read(input);
      expect(text).toContain('"event":"log-limit-reached"');
      expect(Buffer.byteLength(text ?? "")).toBeLessThanOrEqual(512 * 1024);
      expect(yield* logs.read({ ...input, threadId: ThreadId.make("another-thread") })).toBeNull();

      const second = { ...input, callId: "b7d27814-a22f-4409-97f5-4a0cd414aac7" };
      const insert = yield* logs.open(second);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'now' WHERE thread_id = ${input.threadId}`;
      yield* insert({ direction: "received", frame });
      expect(yield* logs.read(input)).toBeNull();
      expect(yield* logs.read(second)).toBeNull();
    }).pipe(Effect.provide(store)),
);
