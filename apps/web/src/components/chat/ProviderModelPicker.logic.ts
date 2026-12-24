import { findCatalogModel } from "@t3tools/shared/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

import type { ModelEsque } from "./providerIconUtils";

/** Keeps a hidden model visible while its provider is locked or turned off. */
export function retainedModelWhileProviderLocked(
  entry: {
    readonly driverKind: ProviderDriverKind;
    readonly enabled: boolean;
    readonly isAvailable: boolean;
    readonly models: ReadonlyArray<
      Pick<ModelEsque, "slug" | "aliases" | "name" | "shortName" | "subProvider">
    >;
  } | null,
  model: string,
): ModelEsque | undefined {
  if (!entry || (entry.enabled && entry.isAvailable) || !model) return undefined;
  if (entry.driverKind === "opencode" || entry.driverKind === "antigravity") return undefined;
  return findCatalogModel(entry.models, model) ?? { slug: model, name: model };
}
