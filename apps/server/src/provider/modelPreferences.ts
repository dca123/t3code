import {
  type CustomModelChange,
  ModelPreferenceError,
  type ModelPreferenceChange,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { defaultInstanceIdForDriver } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { changeCustomModels, readCustomModelEntries } from "@t3tools/shared/model";
import {
  applyServerSettingsPatch,
  modelFavoriteChanges,
  removeModelPreferencesPatch,
  resolveModelFavoriteSlug,
} from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

export function modelPreferences(settings: ServerSettings, provider: ServerProvider) {
  const { instanceId } = provider;
  const config = settings.providerInstances[instanceId]?.config;
  const preferences = settings.providerModelPreferences?.[instanceId];
  const favorites = (settings.favorites ?? [])
    .filter((entry) => entry.provider === instanceId)
    .map((entry) => resolveModelFavoriteSlug([provider], entry));
  return {
    providerInstanceId: instanceId,
    favorites: [...new Set(favorites)],
    hiddenModels: preferences?.hiddenModels ?? [],
    modelOrder: preferences?.modelOrder ?? [],
    customModels: readCustomModelEntries(
      Predicate.isObject(config) ? config.customModels : undefined,
    ).map((entry) => entry.slug),
  };
}

export const applyModelPreferenceChange = Effect.fn("ServerSettings.applyModelPreferenceChange")(
  function* (
    current: ServerSettings,
    provider: ServerProvider,
    change: ModelPreferenceChange | CustomModelChange,
  ) {
    const { instanceId, driver } = provider;
    const instance = current.providerInstances[instanceId];
    if (instance ? instance.driver !== driver : instanceId !== defaultInstanceIdForDriver(driver)) {
      return yield* new ModelPreferenceError({ reason: "stale" });
    }
    const { action } = change;
    const ids = new Set(change.action === "editCustom" ? [change.entry.slug] : change.models);
    if (!ids.size && action !== "reorder") {
      return yield* new ModelPreferenceError({ reason: "empty" });
    }
    const models = [...ids];
    const saved = modelPreferences(current, provider);
    const builtIn = new Set(
      provider.models.filter((model) => !model.isCustom).map((model) => model.slug),
    );
    const custom = new Set(saved.customModels);
    const favorites = (targets: readonly string[], favorite: boolean) =>
      targets.flatMap((model) =>
        modelFavoriteChanges(
          [provider],
          current.favorites ?? [],
          { provider: instanceId, model },
          favorite,
        ),
      );
    const visibility = (targets: readonly string[], hidden: boolean) =>
      targets.map((model) => ({ provider: instanceId, model, hidden }));

    if (action === "favorite" || action === "hide" || action === "reorder") {
      const known = new Set([
        ...builtIn,
        ...custom,
        ...(action === "reorder" ? saved.modelOrder : []),
      ]);
      if (models.some((model) => !known.has(model))) {
        return yield* new ModelPreferenceError({ reason: "unknown" });
      }
    }
    switch (action) {
      case "favorite":
      case "unfavorite":
        if (action === "unfavorite" && current.favorites === null) return current;
        return applyServerSettingsPatch(current, {
          setModelFavorites: favorites(models, action === "favorite"),
        });
      case "hide":
      case "restore":
        if (action === "restore" && !current.providerModelPreferences?.[instanceId]) return current;
        if (action === "hide" && models.some((model) => !builtIn.has(model))) {
          return yield* new ModelPreferenceError({ reason: "custom" });
        }
        return applyServerSettingsPatch(current, {
          setModelsHidden: visibility(models, action === "hide"),
        });
      case "reorder":
        if (models.length === 0 && saved.modelOrder.length === 0) return current;
        return applyServerSettingsPatch(current, {
          setProviderModelOrder: { provider: instanceId, modelOrder: models },
        });
      case "editCustom":
      case "addCustom":
      case "removeCustom": {
        if (driver === "antigravity") {
          return yield* new ModelPreferenceError({ reason: "unsupported" });
        }
        if (
          action === "addCustom" &&
          models.some((model) => builtIn.has(model) && !custom.has(model))
        ) {
          return yield* new ModelPreferenceError({ reason: "builtIn" });
        }
        const original = instance ?? { driver };
        const updated = yield* changeCustomModels(
          original,
          action === "editCustom" ? change : { action, models },
        );
        if (original === updated) return current;
        const next = {
          ...current,
          providerInstances: {
            ...current.providerInstances,
            [instanceId]: updated,
          },
        };
        if (action !== "removeCustom") return next;
        const cleanup = removeModelPreferencesPatch(
          current,
          provider,
          models.filter((model) => custom.has(model)),
        );
        return cleanup ? applyServerSettingsPatch(next, cleanup) : next;
      }
    }
  },
);
