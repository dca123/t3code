import {
  ModelPreferenceError,
  type CustomModelChange,
  type ProviderSettingsMutation,
} from "@t3tools/contracts/settings";
import { readCustomModelEntries } from "@t3tools/shared/model";
import * as Predicate from "effect/Predicate";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import {
  ServerSettingsService,
  redactServerSettingsForClient,
  type SettingsClient,
} from "../serverSettings.ts";

// Older pickers submit an entire instance. Only a single model difference identifies an unambiguous edit.
export const resolveProviderMutation = Effect.fnUntraced(function* (
  mutation: ProviderSettingsMutation | undefined,
  client: SettingsClient,
) {
  if (mutation?.operation !== "upsert") return mutation;
  const { instanceId, instance } = mutation;
  if (!Predicate.isObject(instance.config) || !Array.isArray(instance.config.customModels))
    return mutation;
  const settings = yield* ServerSettingsService;
  const saved = redactServerSettingsForClient(yield* settings.getSettings, client)
    .providerInstances[instanceId] ?? { driver: instance.driver };
  const { customModels: after, ...config } = instance.config;
  const { customModels: before, ...stored } = Predicate.isObject(saved.config) ? saved.config : {};

  const previous = new Map(readCustomModelEntries(before).map((entry) => [entry.slug, entry]));
  const next = readCustomModelEntries(after);
  const changed = next.filter((entry) => !Equal.equals(entry, previous.get(entry.slug)));
  const remaining = new Set(next.map((entry) => entry.slug));
  const removed = [...previous.keys()].filter((slug) => !remaining.has(slug));
  if (changed.length + removed.length === 0) return mutation;
  if (
    changed.length + removed.length !== 1 ||
    !Equal.equals({ ...instance, config }, { ...saved, config: stored })
  )
    return yield* new ModelPreferenceError({ reason: "stale" });
  const entry = changed[0];
  const change: CustomModelChange = !entry
    ? { action: "removeCustom", models: removed }
    : !previous.has(entry.slug)
      ? { action: "addCustom", models: [entry.slug] }
      : {
          action: "editCustom",
          entry: {
            slug: entry.slug,
            name: entry.name,
            ...(entry.capabilities && { capabilities: entry.capabilities }),
          },
        };
  return { operation: "customModels" as const, instanceId, change };
});
