import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Recovery now covers any failure with a provider retry time, not only usage limits.
  // Keep this predicate identical to ProjectionStore's recovery candidate filter.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_usage_limit_idx`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_provider_wait_idx
    ON orchestration_v2_projection_turn_items(thread_id)
    WHERE type = 'error' AND status = 'failed'
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.failure.resetAt') IS NOT NULL
        ELSE 0 END
  `;
});
