import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskDestination } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { forkMigrationManifest } from "../forkMigrations.ts";
import { migrationManifest, runMigrations } from "../Migrations.ts";
import destinationMigration from "./001_ScheduledTaskDestination.ts";
import voiceMigration from "./002_ThreadVoiceCallLog.ts";
import providerWaitMigration from "./003_ProviderWaitRecoveryIndex.ts";

it.effect.each([
  { head: 133, legacy: "none", name: "official Stable before the collision (133)" },
  { head: 119, legacy: "destination", name: "Beta with task destinations (120)" },
  { head: 119, legacy: "voice", name: "Beta with voice history (120/121)" },
  { head: 133, legacy: "voice", name: "already-upgraded fork after an interruption (134/135)" },
  { head: 135, legacy: "wait", name: "fork 0.1.23 (136/137/138)" },
])(
  "upgrades $name without losing saved destinations, deliveries, or voice frames",
  ({ head, legacy }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: head });
      const workspaceStrategy = { type: "worktree", baseRef: "main" } as const;
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "test",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      for (const [id, threadId, mode] of [
        ["bound", "thread", "fresh_session"],
        ["deferred", null, "continue"],
        ["independent", null, "new_thread"],
      ] as const) {
        yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, last_run_status, run_count
        ) VALUES (${id}, 'Review', 'Review CI', 1, '{}', 'project', ${threadId}, ${mode},
          ${JSON.stringify(workspaceStrategy)}, ${JSON.stringify(modelSelection)}, 'auto', 'default',
          'user', 'web', '2026-01-01', '2026-01-01', 'never', 0)
      `;
      }
      yield* sql`
      INSERT INTO scheduled_task_webhook_pending
        (delivery_id, task_id, coalesce_key, due_at, task_json, request_json, delivery_ids_json)
      VALUES ('delivery', 'bound', 'key', 0, '{"projectId":"project","threadId":"thread"}', '{}', '[]')
    `;
      const legacyVoice = legacy === "voice" || legacy === "wait";
      if (legacy !== "none") {
        yield* destinationMigration;
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${head + 1}, 'ScheduledTaskDestination')
        `;
      }
      if (head === 119) {
        yield* sql`DROP INDEX orchestration_v2_projection_messages_deferred_command_idx`;
        yield* sql`
          CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
          ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
          WHERE role = 'user' AND trim(json_extract(payload_json, '$.text'), ' ') GLOB '/*'
        `;
      }
      if (legacyVoice) {
        yield* voiceMigration;
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${head + 2}, 'ThreadVoiceCallLog')
        `;
        yield* sql`
          INSERT INTO thread_voice_call_frames (thread_id, call_id, ordinal, entry)
          VALUES ('thread', 'call', 0, '{"text":"kept"}')
        `;
      }
      if (legacy === "wait") {
        yield* providerWaitMigration;
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${head + 3}, 'ProviderWaitRecoveryIndex')
        `;
      }
      if (head === 133 && legacyVoice) {
        yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_script TEXT`;
        const interrupted = yield* Effect.exit(runMigrations());
        assert.isTrue(Exit.isFailure(interrupted));
        assert.include(String(interrupted), 'Migration "135_ScheduledTaskGateScript" failed');
        assert.deepEqual(
          yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id > 133`,
          [{ migration_id: 134, name: "RefreshLinkLabelSearchText" }],
        );
        yield* sql`ALTER TABLE scheduled_tasks DROP COLUMN gate_script`;
      }
      assert.deepEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id > (head === 133 && legacyVoice ? 134 : head)),
      );
      const ledger = yield* sql<{ migration_id: number; name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        ledger.map(({ migration_id, name }) => [migration_id, name] as const),
        migrationManifest,
      );
      const forkLedger = yield* sql<{ migration_id: number; name: string }>`
        SELECT migration_id, name FROM t3_fork_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        forkLedger.map(({ migration_id, name }) => [migration_id, name] as const),
        forkMigrationManifest,
      );
      yield* sql`PRAGMA query_only = ON`;
      assert.deepEqual(yield* runMigrations(), []);
      yield* sql`PRAGMA query_only = OFF`;
      assert.deepEqual(
        yield* sql`
          SELECT name FROM sqlite_master WHERE name IN (
            'orchestration_v2_projection_turn_items_usage_limit_idx',
            'orchestration_v2_projection_turn_items_provider_wait_idx'
          )
        `,
        [{ name: "orchestration_v2_projection_turn_items_provider_wait_idx" }],
      );
      assert.deepEqual(yield* sql`SELECT DISTINCT send_mode FROM scheduled_tasks`, [
        { send_mode: "queue" },
      ]);
      assert.lengthOf(
        yield* sql`
          SELECT 1 FROM sqlite_master
          WHERE name = 'orchestration_v2_projection_messages_deferred_command_idx'
            AND instr(sql, 'json_valid(payload_json)') > 0
        `,
        1,
      );
      assert.deepEqual(
        yield* sql`SELECT entry FROM thread_voice_call_frames`,
        legacyVoice ? [{ entry: '{"text":"kept"}' }] : [],
      );
      assert.deepEqual(
        yield* sql`
          SELECT pending_outcome_thread_id, pending_outcome_message_id FROM scheduled_tasks
          WHERE task_id = 'bound'
        `,
        [{ pending_outcome_thread_id: null, pending_outcome_message_id: null }],
      );
      const rows = yield* sql<{ task_id: string; destination_json: string }>`
      SELECT task_id, destination_json FROM scheduled_tasks ORDER BY task_id
    `;
      const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(ScheduledTaskDestination));
      const launch = {
        type: "new_thread" as const,
        projectId: ProjectId.make("project"),
        workspaceStrategy,
        modelSelection,
      };
      assert.deepEqual(
        yield* Effect.forEach(rows, (row) =>
          decode(row.destination_json).pipe(
            Effect.map((destination) => [row.task_id, destination] as const),
          ),
        ),
        [
          [
            "bound",
            {
              type: "existing_thread",
              threadId: ThreadId.make("thread"),
              session: "fresh_session",
            },
          ],
          ["deferred", { ...launch, afterLaunch: "continue" as const }],
          ["independent", launch],
        ],
      );
      const pending = yield* sql<{ destination_json: string }>`
      SELECT task_json -> '$.destination' AS destination_json FROM scheduled_task_webhook_pending
    `;
      assert.deepEqual(yield* Effect.forEach(pending, (row) => decode(row.destination_json)), [
        { type: "existing_thread", threadId: ThreadId.make("thread"), session: "continue" },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
