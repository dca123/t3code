import { T, useGT, useLocale, useMessages } from "gt-react";
import * as Schema from "effect/Schema";
import { StarIcon } from "lucide-react";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useLegendListRef } from "~/hooks/useLegendListRef";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ResolvedKeybindingsConfig,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
} from "@t3tools/contracts/keybindings";
import { findCatalogModel, modelDisplayName } from "@t3tools/shared/model";
import { useAtomValue } from "@effect/atom-react";
import {
  formatProviderUpdateRequiredNotice,
  providerUpdateChannelLags,
} from "@t3tools/client-runtime/providerUpdateRequiredModels";
import { useNavigate } from "@tanstack/react-router";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  memo,
  useState,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { ModelListRow } from "./ModelListRow";
import { useProviderWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";
import { getProviderStatusMessage, hasProviderSetup } from "./ProviderStatusBanner";
import { modelPickerModelKey, parseModelPickerModelKey } from "./modelPickerKeys";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxListVirtualized,
} from "../ui/combobox";
import { ModelEsque } from "./providerIconUtils";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { registerModelPickerContent } from "../../modelPickerVisibility";
import { primaryServerKeybindingsAtom } from "../../state/server";
import {
  modelPickerJumpCommandForIndex,
  modelPickerJumpIndexFromCommand,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../keybindings";
import {
  useEnvironmentModelPreferences,
  useToggleEnvironmentModelFavorite,
} from "~/hooks/useSettings";
import { announce } from "~/lib/announce";
import { cn } from "~/lib/utils";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";
import { TooltipProvider } from "../ui/tooltip";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import {
  providerModelKey,
  sortModelsForProviderInstance,
  sortProviderModelItems,
} from "@t3tools/client-runtime/model-ordering";
import { hasRuntimeModelCatalog } from "../../providerModels";
import type { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";

type ModelPickerItem = {
  slug: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  badge?: "new";
  instanceId: ProviderInstanceId;
  driverKind: ProviderDriverKind;
  instanceDisplayName: string;
  notice?: string;
  isUnavailable?: boolean | undefined;
};

function groupPickerModels(
  models: ReadonlyArray<ModelPickerItem>,
  label: (model: ModelPickerItem) => string,
) {
  const groups = new Map<string, ModelPickerItem[]>();
  for (const model of models) {
    const key = label(model);
    const group = groups.get(key);
    if (group) group.push(model);
    else groups.set(key, [model]);
  }
  return groups;
}

function ambiguousModelRoutes(models: ReadonlyArray<ModelPickerItem>): ReadonlyMap<string, string> {
  const byName = groupPickerModels(models, (model) => modelDisplayName(model).toLowerCase());
  const routes = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const byInstanceName = groupPickerModels(group, (model) => model.instanceDisplayName);
    const label = (model: ModelPickerItem) => {
      const peers = byInstanceName.get(model.instanceDisplayName);
      if (peers?.length === 1) return model.instanceDisplayName;
      return `${model.instanceDisplayName} / ${model.subProvider ?? model.instanceId}`;
    };
    const byLabel = groupPickerModels(group, label);
    for (const [route, routedModels] of byLabel) {
      for (const model of routedModels) {
        routes.set(
          modelPickerModelKey(model.instanceId, model.slug),
          routedModels.length > 1 ? `${model.instanceId} / ${model.slug}` : route,
        );
      }
    }
  }
  return routes;
}

export function resolveModelPickerSelectedModel(input: {
  driverKind: ProviderDriverKind | undefined;
  model: string;
  options: ReadonlyArray<ModelEsque>;
}) {
  if (input.driverKind === "antigravity" && input.model === ANTIGRAVITY_DEFAULT_MODEL) {
    const availableModels = input.options.filter(
      (option) => option.slug !== ANTIGRAVITY_DEFAULT_MODEL && !option.isUnavailable,
    );
    return (
      availableModels.find((option) => option.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL)) ??
      availableModels.find((option) => option.isDefault)
    );
  }
  return findCatalogModel(input.options, input.model);
}

function shouldIncludeModelPickerOption(input: {
  readonly entry: ProviderInstanceEntry;
  readonly option: ModelEsque;
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeModel: string;
}): boolean {
  if (input.entry.driverKind === "antigravity" && input.option.slug === ANTIGRAVITY_DEFAULT_MODEL) {
    return false;
  }
  if (isProviderInstancePickerReady(input.entry)) return true;
  return (
    input.entry.enabled &&
    hasRuntimeModelCatalog(input.entry.driverKind) &&
    input.entry.instanceId === input.activeInstanceId &&
    input.option.slug === input.activeModel &&
    input.option.isUnavailable === true
  );
}

function shouldOfferModelPickerSetup(
  entry: ProviderInstanceEntry,
  options: ReadonlyArray<ModelEsque>,
): boolean {
  return (
    entry.enabled &&
    entry.status !== "disabled" &&
    hasProviderSetup(entry.snapshot) &&
    (!isProviderInstancePickerReady(entry) ||
      !entry.installed ||
      entry.snapshot.auth.status === "unauthenticated" ||
      !options.some((option) => !option.isUnavailable))
  );
}

const EMPTY_MODEL_JUMP_LABELS = new Map<string, string>();
const MODEL_LIST_ESTIMATED_ITEM_SIZE = 32;
// Rendered heights in `--spacing` units. Chrome is the search box and list padding, plus a 1px border.
const ROW_UNITS = 8;
const ROW_SEPARATOR_UNITS = 0.5;
const LIST_CHROME_UNITS = 15.5;

function ModelListSeparator() {
  return <div className="h-0.5" />;
}

function modelJumpLabelsByKey(
  modelKeys: ReadonlyArray<string>,
  keybindings: ResolvedKeybindingsConfig,
  terminalOpen: boolean,
): ReadonlyMap<string, string> {
  const shortcutLabelOptions = {
    platform: navigator.platform,
    context: { terminalFocus: false, terminalOpen, modelPickerOpen: true },
  };
  const mapping = new Map<string, string>();
  for (const [index, modelKey] of modelKeys.entries()) {
    const command = modelPickerJumpCommandForIndex(index);
    const label = command && shortcutLabelForCommand(keybindings, command, shortcutLabelOptions);
    if (label) {
      mapping.set(modelKey, label);
    }
  }
  return mapping.size > 0 ? mapping : EMPTY_MODEL_JUMP_LABELS;
}

function ModelPickerProviderNotices({
  setupEntries,
  updateRequiredNotices,
  emptyLabel,
  onRequestClose,
  onOpenProviderSetup,
}: {
  setupEntries: ReadonlyArray<ProviderInstanceEntry>;
  emptyLabel: string;
  updateRequiredNotices: ReadonlyArray<{
    instanceId: ProviderInstanceId;
    notice: string;
    canUpdateInSettings: boolean;
  }>;
  onRequestClose: (() => void) | undefined;
  onOpenProviderSetup: ((instanceId: ProviderInstanceId) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  return (
    <>
      {setupEntries.length > 0 ? (
        <div className="max-h-44 shrink-0 overflow-y-auto border-t border-border/70 p-2">
          {setupEntries.map((entry) => (
            <div key={entry.instanceId} className="px-1 py-1.5 text-xs leading-snug">
              <p className="line-clamp-3 text-muted-foreground">
                {getProviderStatusMessage(entry.snapshot, messages)}
              </p>
              <InlineButton
                className="mt-1"
                onClick={() => {
                  onRequestClose?.();
                  onOpenProviderSetup?.(entry.instanceId);
                }}
              >
                {setupEntries.length > 1
                  ? gt`Set up ${{ provider: entry.displayName }}`
                  : gt`Open provider setup`}
              </InlineButton>
            </div>
          ))}
        </div>
      ) : (
        <ComboboxEmpty className="empty:h-0">{emptyLabel}</ComboboxEmpty>
      )}
      {updateRequiredNotices.map(({ instanceId, notice, canUpdateInSettings }) => (
        <p
          key={instanceId}
          className="shrink-0 border-t border-border/70 px-3 py-2 text-xs leading-snug text-muted-foreground"
        >
          {notice}
          {canUpdateInSettings ? (
            <>
              {" "}
              <InlineButton
                onClick={() => {
                  onRequestClose?.();
                  void navigate({ to: "/settings/providers" });
                }}
              >
                <T>Provider settings</T>
              </InlineButton>
            </>
          ) : null}
        </p>
      ))}
    </>
  );
}

function ModelPickerList({
  listRef,
  itemKeys,
  extraData,
  renderItem,
}: {
  listRef: RefObject<LegendListRef | null>;
  itemKeys: ReadonlyArray<string>;
  extraData: unknown;
  renderItem: (props: { item: string; index: number }) => ReactNode;
}) {
  const gt = useGT();
  const [showTopScrollFade, setShowTopScrollFade] = useState(false);
  const [showBottomScrollFade, setShowBottomScrollFade] = useState(false);
  const updateScrollFades = () => {
    const metrics = listRef.current?.getState();
    if (!metrics) return;
    setShowTopScrollFade(!metrics.isAtStart);
    setShowBottomScrollFade(!metrics.isAtEnd);
  };
  const scrollRef = useLegendListRef(listRef, updateScrollFades);

  return (
    <div
      className={cn(
        "relative min-h-0 overflow-hidden pr-px",
        itemKeys.length > 0 ? "flex-1" : "h-0",
      )}
    >
      <ComboboxListVirtualized aria-label={gt`Models`}>
        <LegendList<string>
          ref={scrollRef}
          data={itemKeys}
          extraData={extraData}
          keyExtractor={(modelKey) => modelKey}
          renderItem={renderItem}
          estimatedItemSize={MODEL_LIST_ESTIMATED_ITEM_SIZE}
          drawDistance={480}
          recycleItems
          contentContainerClassName="pl-2 pr-px"
          ItemSeparatorComponent={ModelListSeparator}
          onLayout={updateScrollFades}
          onScroll={updateScrollFades}
          onReady={updateScrollFades}
          className={cn(
            "scrollbar-gutter-stable h-full overflow-x-hidden overscroll-y-contain py-1.5 [&::-webkit-scrollbar-track]:my-2",
            getVirtualizedScrollFadeClassName({
              top: showTopScrollFade,
              bottom: showBottomScrollFade,
            }),
          )}
        />
      </ComboboxListVirtualized>
    </div>
  );
}

// Capture gives picker shortcuts priority over the composer.
function WindowKeyDownListener({ onKeyDown }: { onKeyDown: (event: KeyboardEvent) => void }) {
  const view = useOwnerWindow();
  const handleKeyDown = useEffectEvent(onKeyDown);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a capture-phase window keydown listener for the picker's lifetime
  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleKeyDown(event);
    view.addEventListener("keydown", listener, true);
    return () => {
      view.removeEventListener("keydown", listener, true);
    };
  }, [view]);
  return null;
}

/** Null until the user presses the star. */
const FavoritesOnlyChoice = Schema.NullOr(Schema.Boolean);

export const ModelPickerContent = memo(function ModelPickerContent(props: {
  preparing?: boolean;
  environmentId: EnvironmentId | null;
  composerOnly: boolean;
  workspaceCwd?: string | null;
  activeInstanceId: ProviderInstanceId;
  model: string;
  selectedModels?: ReadonlyArray<{ instanceId: ProviderInstanceId; model: string }>;
  onToggleModel?: (instanceId: ProviderInstanceId, model: string) => void;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings?: ResolvedKeybindingsConfig;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  terminalOpen: boolean;
  onRequestClose?: () => void;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  getModelDisabledReason?: (instanceId: ProviderInstanceId, model: string) => string | null;
  onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
  /** The owning popup moves focus here when it opens (its `initialFocus`). */
  searchInputRef: RefObject<HTMLInputElement | null>;
  /** Sits beside an effort column: fills the shared row, and stacks above it on narrow screens. */
  docked?: boolean;
  /** Right at the end of the search text moves into the popup's effort column. */
  onFocusEffort?: () => void;
  /** Closes the list column, inside the popup's fixed height. */
  listFooter?: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const {
    searchInputRef,
    keybindings: providedKeybindings,
    modelOptionsByInstance,
    instanceEntries,
    getModelDisabledReason,
    onInstanceModelChange,
    onToggleModel,
    onRequestClose,
    onOpenProviderSetup,
  } = props;
  const [searchQuery, setSearchQuery] = useState("");
  const modelListRef = useRef<LegendListRef | null>(null);
  const view = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this picker's mount to global keydown handlers
  useLayoutEffect(
    () => (props.preparing ? undefined : registerModelPickerContent(view.document)),
    [view, props.preparing],
  );
  const highlightedModelKeyRef = useRef<string | null>(null);
  const { favorites, composerProviderInstances, providerModelPreferences } =
    useEnvironmentModelPreferences(props.environmentId);
  const favoritesSet = new Set(
    favorites.map((fav) =>
      providerModelKey(fav.provider, resolveModelFavoriteSlug(instanceEntries, fav)),
    ),
  );
  const [favoritesOnlyChoice, setFavoritesOnly] = useLocalStorage<boolean | null, boolean | null>(
    `t3code:composer-favorites-only:${props.environmentId}`,
    null,
    FavoritesOnlyChoice,
  );
  const entryByInstanceId = new Map(instanceEntries.map((entry) => [entry.instanceId, entry]));
  const candidateEntries =
    props.composerOnly && composerProviderInstances !== null
      ? Array.from(new Set(composerProviderInstances)).flatMap((instanceId) => {
          const entry = entryByInstanceId.get(instanceId);
          return entry ? [entry] : [];
        })
      : instanceEntries;
  const entries = candidateEntries.filter((entry) => {
    if (props.lockedProvider === null) return true;
    if (entry.driverKind !== props.lockedProvider) return false;
    return (
      !props.lockedContinuationGroupKey ||
      entry.continuationGroupKey === props.lockedContinuationGroupKey
    );
  });
  const activeEntry = entryByInstanceId.get(props.activeInstanceId);
  const activeModel = resolveModelPickerSelectedModel({
    driverKind: activeEntry?.driverKind,
    model: props.model,
    options: modelOptionsByInstance.get(props.activeInstanceId) ?? [],
  });
  const activeModelSlug =
    activeModel?.slug ?? (props.model === ANTIGRAVITY_DEFAULT_MODEL ? "" : props.model);
  const activeModelKey = activeModelSlug
    ? modelPickerModelKey(props.activeInstanceId, activeModelSlug)
    : null;
  const selectedModelKeys = props.selectedModels?.map((selection) => {
    const entry = entryByInstanceId.get(selection.instanceId);
    const model = resolveModelPickerSelectedModel({
      driverKind: entry?.driverKind,
      model: selection.model,
      options: modelOptionsByInstance.get(selection.instanceId) ?? [],
    });
    return modelPickerModelKey(selection.instanceId, model?.slug ?? selection.model);
  });
  const selectedModelKeySet = new Set(
    selectedModelKeys ?? (activeModelKey ? [activeModelKey] : []),
  );
  const { scanning: workspaceModelsScanning } = useProviderWorkspaceSnapshotRefresh({
    environmentId: props.environmentId,
    gitCwd: props.workspaceCwd ?? null,
    instanceId: props.activeInstanceId,
  });
  const serverKeybindings = useAtomValue(primaryServerKeybindingsAtom);
  const keybindings = providedKeybindings ?? serverKeybindings;
  const toggleFavorite = useToggleEnvironmentModelFavorite(props.environmentId, instanceEntries);

  const modelJumpShortcutContext = {
    terminalFocus: false,
    terminalOpen: props.terminalOpen,
    modelPickerOpen: true,
  } as const;
  const flatModels = (() => {
    const out: ModelPickerItem[] = [];
    const seenKeys = new Set<string>();
    for (const entry of entries) {
      const { instanceId } = entry;
      const options = modelOptionsByInstance.get(instanceId) ?? [];
      const scope = props.composerOnly ? entry.snapshot.composerModelIds : undefined;
      const scoped = scope && new Set(scope);
      const visible = scoped
        ? options.filter(
            (model) =>
              scoped.has(model.slug) ||
              model.isCustom ||
              favoritesSet.has(providerModelKey(instanceId, model.slug)),
          )
        : options;
      const models = scope
        ? sortModelsForProviderInstance(visible, {
            modelOrder: [
              ...new Set([...(providerModelPreferences[instanceId]?.modelOrder ?? []), ...scope]),
            ],
          })
        : visible;
      for (const model of models) {
        const key = modelPickerModelKey(instanceId, model.slug);
        if (
          seenKeys.has(key) ||
          !shouldIncludeModelPickerOption({
            entry,
            option: model,
            activeInstanceId: props.activeInstanceId,
            activeModel: activeModelSlug,
          })
        ) {
          continue;
        }
        seenKeys.add(key);
        out.push({
          slug: model.slug,
          name: model.name,
          ...(model.shortName ? { shortName: model.shortName } : {}),
          ...(model.subProvider ? { subProvider: model.subProvider } : {}),
          ...(model.badge ? { badge: model.badge } : {}),
          ...(model.notice ? { notice: model.notice } : {}),
          ...(model.isUnavailable ? { isUnavailable: true } : {}),
          instanceId,
          driverKind: entry.driverKind,
          instanceDisplayName: entry.displayName,
        });
      }
    }
    return out;
  })();

  const isSearching = searchQuery.trim().length > 0;
  const favoriteModels = flatModels.filter((model) =>
    favoritesSet.has(providerModelKey(model.instanceId, model.slug)),
  );
  // Until the user chooses, a list with no favorites shows every model instead of nothing.
  const favoritesOnly = favoritesOnlyChoice ?? favoriteModels.length > 0;
  // Search reaches every model, so one that is not a favorite can still be found.
  const filterFavorites = props.composerOnly && favoritesOnly && !isSearching;
  // The current model stays listed, or the picker would open with nothing selected.
  const candidates = filterFavorites
    ? flatModels.filter(
        (model) =>
          favoriteModels.includes(model) ||
          selectedModelKeySet.has(modelPickerModelKey(model.instanceId, model.slug)),
      )
    : flatModels;
  const visibleModels = isSearching
    ? rankModelPickerSearch(candidates, searchQuery, (model) => ({
        ...model,
        providerDisplayName: model.instanceDisplayName,
        isFavorite: favoritesSet.has(providerModelKey(model.instanceId, model.slug)),
      }))
    : sortProviderModelItems(candidates, {
        favoriteModelKeys: favoritesSet,
        groupFavorites: true,
        instanceOrder: entries.map((entry) => entry.instanceId),
      });
  const providerSetupEntries =
    !isSearching && !filterFavorites && onOpenProviderSetup
      ? entries.filter(
          (entry) =>
            (entry.instanceId === props.activeInstanceId || visibleModels.length === 0) &&
            shouldOfferModelPickerSetup(entry, modelOptionsByInstance.get(entry.instanceId) ?? []),
        )
      : [];
  const updateRequiredNotices = entries.flatMap((entry) => {
    if (!isSearching && entry.instanceId !== props.activeInstanceId) return [];
    const notice = formatProviderUpdateRequiredNotice(
      entry.snapshot,
      searchQuery,
      messages,
      locale,
    );
    return notice
      ? [
          {
            instanceId: entry.instanceId,
            notice,
            canUpdateInSettings: !providerUpdateChannelLags(entry.snapshot, searchQuery),
          },
        ]
      : [];
  });

  const modelJumpModelKeys: string[] = [];
  for (const model of visibleModels) {
    if (getModelDisabledReason?.(model.instanceId, model.slug)) continue;
    modelJumpModelKeys.push(modelPickerModelKey(model.instanceId, model.slug));
    if (modelJumpModelKeys.length === MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.length) break;
  }
  const keyOf = (model: ModelPickerItem) => modelPickerModelKey(model.instanceId, model.slug);
  const allItemKeys = flatModels.map(keyOf);
  const filteredItemKeys = visibleModels.map(keyOf);
  const filteredModelByKey = new Map(visibleModels.map((model) => [keyOf(model), model]));
  const routes = ambiguousModelRoutes(flatModels);
  const emptyLabel = workspaceModelsScanning
    ? gt`Searching project models...`
    : gt`No models found`;
  const listUnits = Math.max(
    0,
    flatModels.length * (ROW_UNITS + ROW_SEPARATOR_UNITS) - ROW_SEPARATOR_UNITS,
  );

  const modelJumpLabelByKey = modelJumpLabelsByKey(
    modelJumpModelKeys,
    keybindings,
    props.terminalOpen,
  );
  const modelListExtraData = {
    routes,
    favoritesSet,
    modelJumpLabelByKey,
    activeModelKey,
    selectedModelKeySet,
  };

  const handleModelSelect = (
    modelSlug: string,
    instanceId: ProviderInstanceId,
    additive = false,
  ): string | null => {
    if (!filteredModelByKey.has(modelPickerModelKey(instanceId, modelSlug))) return null;
    if (getModelDisabledReason?.(instanceId, modelSlug)) return null;
    if (additive && onToggleModel) {
      onToggleModel(instanceId, modelSlug);
    } else {
      onInstanceModelChange(instanceId, modelSlug);
    }
    return modelSlug;
  };

  const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.keyCode === 229 ||
      isCommandPaletteOpen(view)
    ) {
      return;
    }

    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      context: modelJumpShortcutContext,
    });
    const jumpIndex = modelPickerJumpIndexFromCommand(command ?? "");
    if (jumpIndex === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const targetModelKey = modelJumpModelKeys[jumpIndex];
    if (!targetModelKey) {
      return;
    }
    const model = parseModelPickerModelKey(targetModelKey);
    if (!model) {
      return;
    }
    const selectedSlug = handleModelSelect(model.slug, model.instanceId);
    if (selectedSlug === null) return;
    const selected = flatModels.find(
      (item) => item.slug === selectedSlug && item.instanceId === model.instanceId,
    );
    const name = selected ? modelDisplayName(selected) : selectedSlug;
    announce(gt`Model: ${{ name }}`, "model-picker");
  };

  return (
    <TooltipProvider>
      {!props.preparing && <WindowKeyDownListener onKeyDown={onWindowKeyDown} />}
      <div
        className={cn(
          "relative flex w-screen max-w-90 flex-row overflow-hidden",
          props.docked ? "max-sm:h-56 max-sm:w-[min(22.5rem,100vw-2rem)]" : "max-h-86.5",
        )}
        // Docked, the popup sets the height; a minimum here would overflow short windows.
        style={
          props.docked
            ? undefined
            : {
                minHeight: `min(calc(var(--spacing) * ${listUnits + LIST_CHROME_UNITS} + 1px), calc(var(--spacing) * 86.5))`,
              }
        }
        data-model-picker-content="true"
      >
        <Combobox<string, boolean>
          inline
          items={allItemKeys}
          filteredItems={filteredItemKeys}
          inputValue={searchQuery}
          filter={null}
          autoHighlight
          open
          virtualized
          multiple={onToggleModel !== undefined}
          value={onToggleModel ? [...selectedModelKeySet] : activeModelKey}
          onItemHighlighted={(modelKey, eventDetails) => {
            highlightedModelKeyRef.current = typeof modelKey === "string" ? modelKey : null;
            if (eventDetails.reason === "keyboard" && eventDetails.index >= 0) {
              void modelListRef.current?.scrollIndexIntoView?.({
                index: eventDetails.index,
                animated: false,
              });
            }
          }}
          onValueChange={(value, details) => {
            const modelKey = Array.isArray(value)
              ? (value.find((key) => !selectedModelKeySet.has(key)) ??
                [...selectedModelKeySet].find((key) => !value.includes(key)))
              : value;
            if (typeof modelKey !== "string") {
              return;
            }
            const model = parseModelPickerModelKey(modelKey);
            if (model) {
              handleModelSelect(
                model.slug,
                model.instanceId,
                "shiftKey" in details.event && details.event.shiftKey === true,
              );
            }
          }}
        >
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/40">
            <div className="grid grid-cols-[minmax(0,1fr)_auto]">
              <ComboboxSearchInput
                ref={searchInputRef}
                placeholder={gt`Search models...`}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.nativeEvent.isComposing ||
                    e.keyCode === 229 ||
                    ((e.key === "Enter" || e.key === "Escape") &&
                      (e.repeat ||
                        e.altKey ||
                        e.ctrlKey ||
                        e.metaKey ||
                        (e.key === "Escape" && e.shiftKey)))
                  ) {
                    (
                      e as typeof e & { preventBaseUIHandler?: () => void }
                    ).preventBaseUIHandler?.();
                    e.stopPropagation();
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    onRequestClose?.();
                    return;
                  }
                  if (
                    props.onFocusEffort &&
                    e.key === "ArrowRight" &&
                    !e.altKey &&
                    !e.ctrlKey &&
                    !e.metaKey &&
                    !e.shiftKey &&
                    e.currentTarget.selectionStart === searchQuery.length
                  ) {
                    e.preventDefault();
                    e.stopPropagation();
                    // The column shows the selected model's effort, so a highlighted model is picked
                    // first; the owning popup then moves focus to that model's levels.
                    const highlighted = highlightedModelKeyRef.current
                      ? parseModelPickerModelKey(highlightedModelKeyRef.current)
                      : null;
                    const pickedNew =
                      highlighted !== null &&
                      highlightedModelKeyRef.current !== activeModelKey &&
                      handleModelSelect(highlighted.slug, highlighted.instanceId) !== null;
                    if (!pickedNew) props.onFocusEffort();
                    return;
                  }
                  if (e.key === "Enter" && highlightedModelKeyRef.current) {
                    (
                      e as typeof e & { preventBaseUIHandler?: () => void }
                    ).preventBaseUIHandler?.();
                    e.preventDefault();
                    e.stopPropagation();
                    const model = parseModelPickerModelKey(highlightedModelKeyRef.current);
                    if (model) {
                      handleModelSelect(model.slug, model.instanceId, e.shiftKey);
                    }
                    return;
                  }
                  e.stopPropagation();
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onTouchStart={(e) => e.stopPropagation()}
              />
              {props.composerOnly ? (
                <div className="pe-3 pt-2.5">
                  <SharedTooltipTrigger
                    label={gt`Favorites only`}
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Favorites only`}
                        aria-pressed={favoritesOnly}
                        onClick={() => setFavoritesOnly(!favoritesOnly)}
                      >
                        <StarIcon
                          className={cn("size-3.5", favoritesOnly && "fill-current text-warning")}
                        />
                      </Button>
                    }
                  />
                </div>
              ) : null}
            </div>

            <ModelPickerList
              listRef={modelListRef}
              itemKeys={filteredItemKeys}
              extraData={modelListExtraData}
              renderItem={({ item: modelKey, index }) => {
                const model = filteredModelByKey.get(modelKey);
                if (!model) {
                  return null;
                }
                const disabledReason =
                  getModelDisabledReason?.(model.instanceId, model.slug) ?? null;
                return (
                  <ModelListRow
                    key={modelKey}
                    index={index}
                    slug={model.slug}
                    name={modelDisplayName(model)}
                    instanceId={model.instanceId}
                    provider={entries.find((entry) => entry.instanceId === model.instanceId)}
                    route={routes.get(modelKey)}
                    isFavorite={favoritesSet.has(providerModelKey(model.instanceId, model.slug))}
                    isSelected={
                      selectedModelKeys !== undefined
                        ? selectedModelKeySet.has(modelKey)
                        : modelKey === activeModelKey
                    }
                    showNewBadge={model.badge === "new"}
                    unavailable={model.isUnavailable === true}
                    notice={model.notice}
                    jumpLabel={modelJumpLabelByKey.get(modelKey) ?? null}
                    disabledReason={disabledReason}
                    onToggleFavorite={toggleFavorite}
                  />
                );
              }}
            />
            <ModelPickerProviderNotices
              setupEntries={providerSetupEntries}
              updateRequiredNotices={updateRequiredNotices}
              emptyLabel={filterFavorites ? gt`No favorite models` : emptyLabel}
              onRequestClose={onRequestClose}
              onOpenProviderSetup={onOpenProviderSetup}
            />
            {props.listFooter}
          </div>
        </Combobox>
      </div>
    </TooltipProvider>
  );
});
