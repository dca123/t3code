import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { piHome } from "./usage.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");

const decodeCodexModelsCache = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      models: Schema.Array(
        Schema.Struct({
          slug: Schema.String,
          default_reasoning_level: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
);

/** Recommended thinking levels by the vendor's own model id. */
export type RecommendedThinking = ReadonlyMap<string, string>;

/**
 * The levels T3's Claude and Codex providers start on, for the same models reached through Pi.
 * Claude's come from the model manifest and Codex's from the catalog its CLI keeps on disk.
 */
export const readRecommendedThinking = Effect.fn("PiProvider.readRecommendedThinking")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const catalogs = yield* ModelCatalog.ModelCatalog;
  const levels = new Map<string, string>();

  const claude = yield* catalogs.current(CLAUDE);
  for (const model of claude?.models ?? []) {
    const effort = model.capabilities?.optionDescriptors?.find(({ id }) => id === "effort");
    if (effort?.type !== "select") continue;
    const level = effort.options.find((option) => option.isDefault)?.id;
    if (level === undefined) continue;
    for (const id of [model.slug, ...(model.aliases ?? [])]) levels.set(id, level);
  }

  const home = piHome(environment, yield* HostProcess.HomeDirectory, yield* HostProcess.Platform);
  const codexHome = environment.CODEX_HOME
    ? expandHomePath(environment.CODEX_HOME, home)
    : path.join(home, ".codex");
  const codex = yield* fs
    .readFileString(path.join(codexHome, "models_cache.json"))
    .pipe(Effect.option);
  for (const model of Option.getOrUndefined(Option.flatMap(codex, decodeCodexModelsCache))
    ?.models ?? []) {
    if (model.default_reasoning_level) levels.set(model.slug, model.default_reasoning_level);
  }
  return levels as RecommendedThinking;
});

/** Pi slugs are "provider/model", and gateways nest the vendor: "openrouter/anthropic/claude-…". */
export function recommendedThinkingFor(levels: RecommendedThinking, slug: string) {
  const id = slug.slice(slug.lastIndexOf("/") + 1);
  // Claude Code reports some models by dated id, such as `claude-haiku-4-5-20251001`.
  return levels.get(id) ?? levels.get(id.replace(/-\d{8}$/, ""));
}
