import { sha256 } from "@noble/hashes/sha2";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Hex from "effect/encoding/Hex";
import { useEffect } from "react";
import { create } from "zustand";
import { useStableCallback } from "~/hooks/useStableCallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { filesystemEnvironment, useFilesystemReadAccess } from "~/state/filesystem";
import { projectEnvironment } from "~/state/projects";

export type StandingRole = "personal" | "project";
type Homes = ReadonlyMap<ThreadId, StandingRole>;
export const useStandingAgents = create<ReadonlyMap<EnvironmentId, Homes>>(() => new Map());

// Pi keys its per-thread directory by SHA-256 of the raw thread id, not T3's scoped key.
const encoder = new TextEncoder();
const directory = "~/.pi/agent/thread-instructions/";
const query = { label: "Read standing agent roles", refresh: true, reportFailure: false };

async function readHomes(environmentId: EnvironmentId, threads: readonly EnvironmentThreadShell[]) {
  const listing = await executeAtomQuery(
    appAtomRegistry,
    filesystemEnvironment.browse({ environmentId, input: { partialPath: directory } }),
    query,
  );
  if (listing._tag === "Failure") return null;
  const names = new Set(listing.value.entries.map((entry) => entry.name));
  const homes = new Map<ThreadId, StandingRole>();
  if (!names.size) return homes;
  const previous = useStandingAgents.getState().get(environmentId);
  const candidates = new Map<ThreadId, string>();
  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
    const hash = Hex.encode(sha256(encoder.encode(thread.id)));
    if (names.has(hash)) candidates.set(thread.id, hash);
    if (candidates.size === names.size) break;
  }
  await Promise.all(
    Array.from(candidates, async ([key, hash]) => {
      const file = await executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.readFile({
          environmentId,
          input: {
            cwd: listing.value.parentPath,
            relativePath: `${directory}${hash}/role`,
            allowMissing: true,
          },
        }),
        query,
      );
      const role = file._tag === "Failure" ? previous?.get(key) : file.value.contents.trim();
      if (role === "personal" || role === "project") homes.set(key, role);
    }),
  );
  return homes;
}

export function StandingAgentSync({
  environmentId,
  threads,
}: {
  environmentId: EnvironmentId;
  threads: readonly EnvironmentThreadShell[];
}) {
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  const read = useStableCallback(() => readHomes(environmentId, threads));
  let count = 0,
    latest = "",
    pinned = "";
  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
    count += 1;
    if (thread.pinnedAt) pinned += `:${thread.pinnedAt}`;
    const completed = thread.latestRun?.completedAt;
    if (completed && completed > latest) latest = completed;
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Pi writes role files outside T3; recheck on turn completion, pin changes and return to the app.
  useEffect(() => {
    if (!canReadFiles || !count) return;
    let revision = 0;
    const sync = () => {
      revision += 1;
      const request = revision;
      void read().then((homes) => {
        if (request !== revision || !homes) return;
        useStandingAgents.setState((current) => {
          const prior = current.get(environmentId);
          if (
            (prior?.size ?? 0) === homes.size &&
            [...homes].every(([key, role]) => prior?.get(key) === role)
          )
            return current;
          return new Map(current).set(environmentId, homes);
        }, true);
      });
    };
    sync();
    window.addEventListener("focus", sync);
    return () => {
      revision += 1;
      window.removeEventListener("focus", sync);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A pin or completed turn may signal a role change without adding a thread.
  }, [environmentId, canReadFiles, read, count, latest, pinned]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Forget the host's roles when its filesystem is disconnected.
  useEffect(() => {
    if (!canReadFiles) return;
    return () => {
      useStandingAgents.setState((current) => {
        if (!current.has(environmentId)) return current;
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }, true);
    };
  }, [environmentId, canReadFiles]);
  return null;
}
