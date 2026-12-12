type MigrationRow = { readonly id: number; readonly name: string };

export const CONFIGURED_GATE_SCRIPT_QUERY =
  "SELECT 1 FROM scheduled_tasks WHERE gate_script IS NOT NULL LIMIT 1";

export const UNSUPPORTED_GATE_SCRIPT_MESSAGE =
  "T3 Code could not open this database because this build does not support saved scheduled-task gate scripts. Use the build that saved them so timed tasks do not run without their gates.";

export function hasGateScriptMigration(history: ReadonlyArray<MigrationRow>): boolean {
  return history.some(({ id, name }) => id === 135 && name === "ScheduledTaskGateScript");
}

export function reconciledForkMigrationHistory(
  history: ReadonlyArray<MigrationRow>,
  manifest: ReadonlyArray<readonly [id: number, name: string]>,
): ReadonlyArray<MigrationRow> {
  const recorded = new Map(history.map(({ id, name }) => [id, name]));
  for (const forkStart of [120, 134]) {
    if (recorded.get(forkStart) !== "ScheduledTaskDestination") continue;
    const prefix = history.filter(({ id }) => id < forkStart);
    if (prefix.length !== forkStart - 1) continue;
    if (manifest.some(([id, name]) => id < forkStart && recorded.get(id) !== name)) continue;
    const tail = history.length - prefix.length;
    if (tail === 1 || (tail === 2 && recorded.get(forkStart + 1) === "ThreadVoiceCallLog")) {
      return prefix;
    }
  }
  return history;
}
