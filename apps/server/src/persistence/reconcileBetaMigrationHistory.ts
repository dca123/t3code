import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

function isLegacyBetaTip(history: ReadonlyArray<MigrationRow>): boolean {
  const tail = history.filter(({ id }) => id >= 120);
  return (
    (tail.length === 1 || tail.length === 2) &&
    tail.some(({ id, name }) => id === 120 && name === "ScheduledTaskDestination") &&
    (tail.length === 1 || tail.some(({ id, name }) => id === 121 && name === "ThreadVoiceCallLog"))
  );
}

export function reconciledBetaMigrationHistory(history: ReadonlyArray<MigrationRow>) {
  return isLegacyBetaTip(history) ? history.filter(({ id }) => id < 120) : history;
}

export const reconcileBetaMigrationHistory = Effect.fn("reconcileBetaMigrationHistory")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql`
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
    `;
    if (tables.length === 0) return;

    yield* sql.withTransaction(
      Effect.gen(function* () {
        const tail = yield* sql<MigrationRow>`
          SELECT migration_id AS id, name FROM effect_sql_migrations WHERE migration_id >= 120
        `;
        if (!isLegacyBetaTip(tail)) return;
        // Moving the rows to 134/135 now would make the migrator skip upstream 120–133.
        // Remove only the old ledger entries; the renumbered migrations preserve their schema.
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 120`;
      }),
    );
  },
);
