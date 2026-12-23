import * as Effect from "effect/Effect";
import type * as Migrator from "effect/sql/Migrator";

type MigrationRow = { readonly id: number; readonly name: string };

/** Fork migrations have their own ledger, so upstream can never take one of their ids. */
export const FORK_MIGRATIONS_TABLE = "t3_fork_migrations";

// Fork builds through 0.1.23 recorded these in upstream's ledger, and conversion runs them again.
// Each one must leave a database that already has its schema unchanged.
const forkMigrationEntries = [
  [1, "ScheduledTaskDestination", () => import("./ForkMigrations/001_ScheduledTaskDestination.ts")],
  [2, "ThreadVoiceCallLog", () => import("./ForkMigrations/002_ThreadVoiceCallLog.ts")],
  [
    3,
    "ProviderWaitRecoveryIndex",
    () => import("./ForkMigrations/003_ProviderWaitRecoveryIndex.ts"),
  ],
] as const;

export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);
export const FORK_MIGRATION_HEAD = Math.max(...forkMigrationManifest.map(([id]) => id));

export const forkMigrationLoader: Migrator.Loader<never> = Effect.succeed(
  forkMigrationEntries.map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
);

const sharedLedgerNames: ReadonlySet<string> = new Set(
  forkMigrationManifest.map(([, name]) => name),
);

/** The shared ledger without the trailing entries that fork builds through 0.1.23 wrote to it. */
export function withoutForkMigrations(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> {
  const start = history.findIndex(({ name }) => sharedLedgerNames.has(name));
  if (start === -1) return history;
  // A different build's entry after ours means an unknown schema; leave it for the history check.
  return history.slice(start).every(({ name }) => sharedLedgerNames.has(name))
    ? history.slice(0, start)
    : history;
}
