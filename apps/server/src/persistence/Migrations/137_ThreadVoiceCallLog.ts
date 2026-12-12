import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_voice_call_frames (
      thread_id TEXT NOT NULL,
      call_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      entry TEXT NOT NULL,
      PRIMARY KEY (thread_id, call_id, ordinal)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS thread_voice_call_log_delete
    AFTER UPDATE OF deleted_at ON orchestration_v2_projection_threads
    WHEN NEW.deleted_at IS NOT NULL
    BEGIN
      DELETE FROM thread_voice_call_frames WHERE thread_id = NEW.thread_id;
    END
  `;
});
