import { type CustomModelChange, ModelPreferenceError } from "@t3tools/contracts/settings";
import {
  CustomModelSetting,
  MAX_CUSTOM_MODEL_LENGTH,
  type ProviderOptionChoice,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
  ModelCapabilities,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
} from "@t3tools/contracts/model";
import {
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { copySorted } from "./Array.ts";

const DEFAULT_PROVIDER_DRIVER_KIND = ProviderDriverKind.make("codex");

export function modelSelectionCommandType(
  currentInstanceId: ProviderInstanceId,
  selection: ModelSelection,
) {
  return currentInstanceId === selection.instanceId
    ? ("thread.model-selection.set" as const)
    : ("provider.switch" as const);
}

export interface SelectableModelOption {
  slug: string;
  name: string;
  aliases?: ReadonlyArray<string> | undefined;
}

export function createModelCapabilities(input: {
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}): ModelCapabilities {
  return {
    optionDescriptors: input.optionDescriptors.map(cloneDescriptor),
  };
}

function getRawSelectionValueById(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  const selection = selections?.find((candidate) => candidate.id === id);
  return selection?.value;
}

function getProviderOptionSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  return getRawSelectionValueById(selections, id);
}

function getProviderOptionStringSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "string" ? value : undefined;
}

function getProviderOptionBooleanSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): boolean | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "boolean" ? value : undefined;
}

export function getModelSelectionStringOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): string | undefined {
  return getProviderOptionStringSelectionValue(modelSelection?.options, id);
}

export function getModelSelectionBooleanOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): boolean | undefined {
  return getProviderOptionBooleanSelectionValue(modelSelection?.options, id);
}

function canonicalModelSelectionOptions(
  modelSelection: ModelSelection,
): ReadonlyArray<readonly [id: string, value: string | boolean]> {
  return copySorted(
    (modelSelection.options ?? []).map(
      (selection): readonly [id: string, value: string | boolean] => [
        selection.id,
        selection.value,
      ],
    ),
    // Stable sort: readers use the first entry for an id, so same-id order must survive.
    ([leftId], [rightId]) => (leftId < rightId ? -1 : leftId > rightId ? 1 : 0),
  );
}

export function modelSelectionsEqual(left: ModelSelection, right: ModelSelection): boolean {
  if (left.instanceId !== right.instanceId || left.model !== right.model) {
    return false;
  }
  const leftOptions = canonicalModelSelectionOptions(left);
  const rightOptions = canonicalModelSelectionOptions(right);
  return (
    leftOptions.length === rightOptions.length &&
    leftOptions.every(
      ([id, value], index) => id === rightOptions[index]?.[0] && value === rightOptions[index]?.[1],
    )
  );
}

/**
 * Whether a composer's draft model pick is what the thread already runs. Web sends
 * `fastMode: false` for models with a fast toggle while mobile omits it, so off counts as unset.
 */
export function draftModelPickMatchesThread(pick: ModelSelection, thread: ModelSelection): boolean {
  const withoutFastModeOff = (selection: ModelSelection) => {
    const fastMode = selection.options?.find((option) => option.id === "fastMode");
    return createModelSelection(selection.instanceId, selection.model, [
      ...(selection.options?.filter((option) => option.id !== "fastMode") ?? []),
      ...(fastMode !== undefined && fastMode.value !== false ? [fastMode] : []),
    ]);
  };
  return modelSelectionsEqual(withoutFastModeOff(pick), withoutFastModeOff(thread));
}

/** Cursor ACP can default Fast to true; T3 requires a user selection. */
export function withImplicitFastModeDefault(
  caps: ModelCapabilities,
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const hasExplicitFastMode = modelOptions?.some((selection) => selection.id === "fastMode");
  if (hasExplicitFastMode) {
    return modelOptions ?? undefined;
  }
  const hasFastModeDescriptor = caps.optionDescriptors?.some(
    (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
  );
  if (!hasFastModeDescriptor) {
    return modelOptions ?? undefined;
  }
  return [...(modelOptions ?? []), { id: "fastMode", value: false }];
}

function resolveDescriptorChoiceValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
  raw: string | null | undefined,
): string | undefined {
  const trimmed = trimOrNull(raw);
  if (!trimmed) {
    return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.length === 0) {
    return trimmed;
  }
  if (
    descriptor.promptInjectedValues?.includes(trimmed) &&
    descriptor.options.some((option) => option.id === trimmed)
  ) {
    return descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.some((option) => option.id === trimmed)) {
    return trimmed;
  }
  return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
}

// Prompt-injected levels such as Ultrathink still work when typed, but pickers and agents' option
// lists do not offer them.
export function selectableProviderOptionChoices(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
) {
  return descriptor.options.filter(
    (option) => !descriptor.promptInjectedValues?.includes(option.id),
  );
}

function cloneDescriptor(descriptor: ProviderOptionDescriptor): ProviderOptionDescriptor {
  return descriptor.type === "select"
    ? {
        ...descriptor,
        options: [...descriptor.options],
        ...(descriptor.promptInjectedValues
          ? { promptInjectedValues: [...descriptor.promptInjectedValues] }
          : {}),
      }
    : { ...descriptor };
}

function cloneSelection(selection: ProviderOptionSelection): ProviderOptionSelection {
  return { ...selection };
}

function withDescriptorCurrentValue(
  descriptor: ProviderOptionDescriptor,
  rawCurrentValue: string | boolean | undefined,
): ProviderOptionDescriptor {
  if (descriptor.type === "boolean") {
    if (typeof rawCurrentValue === "boolean") {
      return {
        ...descriptor,
        currentValue: rawCurrentValue,
      };
    }
    return descriptor;
  }
  const currentValue =
    typeof rawCurrentValue === "string"
      ? resolveDescriptorChoiceValue(descriptor, rawCurrentValue)
      : resolveDescriptorChoiceValue(descriptor, descriptor.currentValue);
  if (!currentValue) {
    const { currentValue: _unusedCurrentValue, ...rest } = descriptor;
    return rest;
  }
  return {
    ...descriptor,
    currentValue,
  };
}

// Ultracode was a Claude effort level before it became its own toggle; that level ran at xhigh.
export function withLegacyUltracodeEffort<
  Selections extends ReadonlyArray<ProviderOptionSelection> | null | undefined,
>(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: Selections,
): Selections | Array<ProviderOptionSelection> {
  if (
    getRawSelectionValueById(selections, "effort") !== "ultracode" ||
    !descriptors?.some(
      (descriptor) => descriptor.id === "ultracode" && descriptor.type === "boolean",
    )
  ) {
    return selections;
  }
  return [
    ...(selections ?? []).map((selection) =>
      selection.id === "effort" && selection.value === "ultracode"
        ? { id: "effort", value: "xhigh" }
        : selection,
    ),
    ...(getRawSelectionValueById(selections, "ultracode") === undefined
      ? [{ id: "ultracode", value: true }]
      : []),
  ];
}

export function getProviderOptionDescriptors(input: {
  caps: ModelCapabilities;
  selections?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  const { caps } = input;
  const baseDescriptors = (caps.optionDescriptors ?? []).map(cloneDescriptor);
  const selections = withLegacyUltracodeEffort(baseDescriptors, input.selections);

  return baseDescriptors.map((descriptor) =>
    withDescriptorCurrentValue(
      descriptor,
      getRawSelectionValueById(selections, descriptor.id) ?? descriptor.currentValue,
    ),
  );
}

function getReportedOptionValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  if (
    !selection ||
    !reportedSelection ||
    selection.instanceId !== reportedSelection.instanceId ||
    selection.model !== reportedSelection.model ||
    selection.options?.some((option) => option.id === id)
  )
    return undefined;
  return getRawSelectionValueById(reportedSelection.options, id);
}

export function getProviderOptionStatedValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  return (
    getRawSelectionValueById(selection?.options, id) ??
    getReportedOptionValue(id, selection, reportedSelection)
  );
}

/** The variant choice that sends no variant; distinct from any variant name a provider defines. */
export const DEFAULT_VARIANT_CHOICE_ID = "t3:default";

export function getProviderOptionCurrentValue(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | boolean | undefined {
  if (!descriptor) {
    return undefined;
  }
  const hasExplicitOption = selection?.options?.some((option) => option.id === descriptor.id);
  // Reported values are display-only; callers that build dispatch options omit this context.
  const reportedValue = getReportedOptionValue(descriptor.id, selection, reportedSelection);
  const offersDefaultVariant =
    descriptor.type === "select" &&
    descriptor.id === "variant" &&
    descriptor.options.some((option) => option.id === DEFAULT_VARIANT_CHOICE_ID);
  // OpenCode 2 reports a session without a variant as "default", unless the model names one so.
  const reportsNoVariant =
    offersDefaultVariant &&
    reportedValue === "default" &&
    !descriptor.options.some((option) => option.id === reportedValue);
  if (reportedValue !== undefined && !reportsNoVariant) return reportedValue;
  // Without an explicit variant none is sent, which is exactly the catalog's Default choice.
  if (offersDefaultVariant && selection && !hasExplicitOption) return DEFAULT_VARIANT_CHOICE_ID;
  if (descriptor.id === "variant" && selection && !hasExplicitOption) return undefined;
  if (descriptor.type === "boolean") {
    return descriptor.currentValue;
  }
  if (descriptor.currentValue) {
    return descriptor.currentValue;
  }
  return descriptor.options.find((option) => option.isDefault)?.id;
}

export function getProviderOptionCurrentLabel(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === "boolean") {
    return typeof descriptor.currentValue === "boolean"
      ? descriptor.currentValue
        ? "On"
        : "Off"
      : undefined;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
  return (
    descriptor.options.find((option) => option.id === currentValue)?.label ??
    (getReportedOptionValue(descriptor.id, selection, reportedSelection) === "default"
      ? "Default"
      : descriptor.id === "variant"
        ? "Unknown"
        : undefined)
  );
}

/** Custom model presets store translated labels. Providers can also give a named tier their own id. */
export function serviceTierSpeed(
  option: ProviderOptionChoice | undefined,
): "fast" | "ultrafast" | null {
  if (!option || option.id === "default") return null;
  if (option.id === "ultrafast") return "ultrafast";
  if (option.id === "fast" || option.id === "priority") return "fast";
  return option.label === "Fast" ? "fast" : option.label === "Ultrafast" ? "ultrafast" : null;
}

export function buildProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!descriptors || descriptors.length === 0) {
    return undefined;
  }

  const nextSelections: Array<ProviderOptionSelection> = [];

  for (const descriptor of descriptors) {
    const value = getProviderOptionCurrentValue(descriptor);
    if (typeof value === "string" || typeof value === "boolean") {
      nextSelections.push({ id: descriptor.id, value });
    }
  }

  return nextSelections.length > 0 ? nextSelections : undefined;
}

export function buildExplicitProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!selections || selections.length === 0) {
    return undefined;
  }
  const explicitIds = new Set(
    withLegacyUltracodeEffort(descriptors, selections).map(({ id }) => id),
  );
  const normalized = buildProviderOptionSelectionsFromDescriptors(descriptors)?.filter(
    (selection) => explicitIds.has(selection.id),
  );
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function isClaudeUltrathinkPrompt(text: string | null | undefined): boolean {
  return typeof text === "string" && /\bultrathink\b/i.test(text);
}

export function codexModelFamily(slug: string): string {
  return slug.startsWith("openai.gpt-") ? slug.slice("openai.".length) : slug;
}

// OpenAI's open-weight line is only known by its full name, so GPT-OSS keeps its family.
const MODEL_FAMILY = /^(?:Claude|GPT(?![\s-]*OSS)|Gemini|Grok|Muse)[\s-]+/;
const MODEL_VERSION = /^v?\d+(?:\.\d+)*[a-z]?$/i;
const MODEL_VENDOR_PREFIX = /^[A-Z][\w.&\- ]{0,24}: (?=\S)/;

// Words that describe a variant rather than name a model: "GPT-5.4 Mini" as "Mini 5.4" would not
// say whose model it is.
const MODEL_VARIANT_WORDS = new Set(
  (
    "pro flash mini max lite nano ultra plus fast turbo preview latest thinking reasoning build " +
    "code image vision audio live custom tools exp experimental chat tts stt non transcribe"
  ).split(" "),
);

const isModelNameWord = (word: string) =>
  !MODEL_VERSION.test(word) && !MODEL_VARIANT_WORDS.has(word.toLowerCase());

/** Puts a model's own name before its version: "GPT-6.3 Astra" is "Astra 6.3". */
function formatModelName(name: string): string {
  const unprefixed = name.replace(MODEL_VENDOR_PREFIX, "");
  const family = MODEL_FAMILY.exec(unprefixed)?.[0];
  if (family === undefined) {
    return unprefixed.split(/[\s-]+/).some(isModelNameWord) ? unprefixed : name;
  }
  const [, words = "", qualifier = ""] =
    /^(.*?)(\s*[([].*)?$/.exec(unprefixed.slice(family.length)) ?? [];
  const parts = words.split(/[\s-]+/).filter((word) => word.length > 0);
  const versionIndex = parts.findIndex((word) => MODEL_VERSION.test(word));
  const version = parts.slice(versionIndex, versionIndex + 1);
  const rest = parts.filter((_, index) => index !== versionIndex);
  const variantIndex = rest.findIndex((word) => !isModelNameWord(word));
  const nameLength = variantIndex === -1 ? rest.length : variantIndex;
  if (nameLength === 0) return unprefixed;
  return (
    [...rest.slice(0, nameLength), ...version, ...rest.slice(nameLength)].join(" ") + qualifier
  );
}

/** Names a model known only by its slug, as `modelDisplayName` names one from a catalog. */
export function formatModelSlugName(slug: string): string {
  const name = slug.slice(slug.lastIndexOf("/") + 1);
  if (!/^(gpt|claude-(opus|sonnet|haiku|fable)|gemini|grok|composer)-\d/i.test(name)) return slug;
  const words = name
    .replace(/^(claude-[a-z]+-\d+)-(\d{1,2})(?=-|\[|$)/i, "$1.$2")
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  return formatModelName(words.replace(/^gpt /i, "GPT-"));
}

/** The name every client shows for a model. `name` stays as the provider reports it, for search. */
export function modelDisplayName(model: {
  readonly name: string;
  readonly slug?: string | undefined;
  readonly shortName?: string | undefined;
  readonly subProvider?: string | undefined;
}): string {
  if (model.shortName) return model.shortName;
  if (model.name === model.slug) return formatModelSlugName(model.slug);
  const qualifier = model.subProvider?.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const unqualified = qualifier
    ? model.name.replace(new RegExp(`^${qualifier}(?:\\s*[.:/-]\\s*|\\s+)`, "iu"), "").trim()
    : "";
  return formatModelName(unqualified || model.name);
}

export function normalizeModelSlug(
  model: string | null | undefined,
  provider: ProviderDriverKind = DEFAULT_PROVIDER_DRIVER_KIND,
): string | null {
  const trimmed = normalizeCustomModelSlug(model);
  if (!trimmed) {
    return null;
  }

  const aliases = MODEL_SLUG_ALIASES_BY_PROVIDER[provider] ?? {};
  const aliased = Object.prototype.hasOwnProperty.call(aliases, trimmed)
    ? aliases[trimmed]
    : undefined;
  return typeof aliased === "string" ? aliased : trimmed;
}

/** Custom model identifiers are provider-owned, so only trim them; never expand aliases. */
export function normalizeCustomModelSlug(model: string | null | undefined): string | null {
  if (typeof model !== "string") {
    return null;
  }

  return model.trim() || null;
}

export interface CustomModelDefinition {
  readonly slug: string;
  readonly name: string;
  readonly capabilities: ModelCapabilities | null;
}

const decodeCustomModelCapabilities = Schema.decodeUnknownOption(ModelCapabilities);

export function readCustomModelEntries(value: unknown): CustomModelDefinition[] {
  if (!Array.isArray(value)) return [];
  const entries: CustomModelDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const record =
      typeof raw === "string"
        ? { slug: raw }
        : raw !== null && typeof raw === "object"
          ? (raw as { slug?: unknown; name?: unknown; capabilities?: unknown })
          : null;
    if (!record) continue;
    const slug = normalizeCustomModelSlug(typeof record.slug === "string" ? record.slug : null);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const name =
      (typeof record.name === "string" ? normalizeCustomModelSlug(record.name) : null) ?? slug;
    const capabilities =
      record.capabilities === undefined || record.capabilities === null
        ? null
        : Option.getOrNull(decodeCustomModelCapabilities(record.capabilities));
    entries.push({
      slug,
      name,
      capabilities: capabilities
        ? createModelCapabilities({ optionDescriptors: capabilities.optionDescriptors ?? [] })
        : null,
    });
  }
  return entries;
}

export function toCustomModelSetting(entry: CustomModelDefinition): CustomModelSetting {
  const descriptors = entry.capabilities?.optionDescriptors ?? [];
  const name = entry.name !== entry.slug ? entry.name : undefined;
  if (!name && descriptors.length === 0) return entry.slug;
  return {
    slug: entry.slug,
    ...(name ? { name } : {}),
    ...(descriptors.length > 0
      ? { capabilities: createModelCapabilities({ optionDescriptors: descriptors }) }
      : {}),
  };
}

const isCustomList = Schema.is(Schema.Array(CustomModelSetting));
export const changeCustomModels = Effect.fn("ModelPreferences.changeCustomModels")(function* (
  instance: ProviderInstanceConfig,
  change: CustomModelChange,
) {
  const { action } = change;
  const ids = new Set(change.action === "editCustom" ? [change.entry.slug] : change.models);
  const config = instance.config === undefined ? {} : instance.config;
  if (!Predicate.isObject(config) || Array.isArray(config)) {
    return yield* new ModelPreferenceError({ reason: "config" });
  }
  const entries = config.customModels === undefined ? [] : config.customModels;
  if (!isCustomList(entries)) return yield* new ModelPreferenceError({ reason: "config" });
  const slug = (entry: CustomModelSetting) =>
    (typeof entry === "string" ? entry : entry.slug).trim();
  const custom = new Set(entries.map(slug));
  const changed = [...ids].filter((model) =>
    action === "addCustom" ? !custom.has(model) : custom.has(model),
  );
  if (!changed.length) {
    if (action === "editCustom") return yield* new ModelPreferenceError({ reason: "stale" });
    return instance;
  }
  if (action === "addCustom" && changed.some((model) => model.length > MAX_CUSTOM_MODEL_LENGTH)) {
    return yield* new ModelPreferenceError({ reason: "length" });
  }
  let customModels: readonly CustomModelSetting[];
  if (change.action === "editCustom") {
    const edit = toCustomModelSetting({
      slug: change.entry.slug,
      name: change.entry.name ?? change.entry.slug,
      capabilities: change.entry.capabilities ?? null,
    });
    customModels = entries.map((entry) => (slug(entry) === change.entry.slug ? edit : entry));
  } else if (action === "addCustom") {
    customModels = [...entries, ...changed];
  } else {
    customModels = entries.filter((entry) => !ids.has(slug(entry)));
  }

  return { ...instance, config: { ...config, customModels } };
});

/** A saved selection can name a model by an alias, such as Pi's or Antigravity's default. */
export function findCatalogModel<
  Model extends { readonly slug: string; readonly aliases?: ReadonlyArray<string> | undefined },
>(models: ReadonlyArray<Model> | undefined, model: string | null | undefined): Model | undefined {
  if (!model) return undefined;
  return (
    models?.find((candidate) => candidate.slug === model) ??
    models?.find((candidate) => candidate.aliases?.includes(model))
  );
}

export function resolveSelectableModel(
  provider: ProviderDriverKind,
  value: string | null | undefined,
  options: ReadonlyArray<SelectableModelOption>,
): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const direct = options.find((option) => option.slug === trimmed);
  if (direct) {
    return direct.slug;
  }

  const byName = options.find((option) => option.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) {
    return byName.slug;
  }

  const byAlias = options.find((option) =>
    option.aliases?.some((alias) => alias.toLowerCase() === trimmed.toLowerCase()),
  );
  if (byAlias) {
    return byAlias.slug;
  }

  const normalized = normalizeModelSlug(trimmed, provider);
  if (!normalized) {
    return null;
  }

  const resolved = options.find((option) => option.slug === normalized);
  return resolved ? resolved.slug : null;
}

function trimOrNull<T extends string>(value: T | null | undefined): T | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim() as T;
  return trimmed || null;
}

function cloneSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Array<ProviderOptionSelection> {
  return selections.map(cloneSelection);
}

export function createModelSelection(
  instanceId: ProviderInstanceId,
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection> | null,
): ModelSelection {
  const selections = options ? cloneSelections(options) : [];
  const base: ModelSelection = {
    instanceId,
    model,
  };
  return selections.length > 0 ? { ...base, options: selections } : base;
}

// A queued turn keeps its other explicit choices even if the catalog changed while offline.
export function normalizeQueuedCodexEffort(
  selection: ModelSelection,
  capabilities: ModelCapabilities | null | undefined,
): ModelSelection {
  const effort = getModelSelectionStringOptionValue(selection, "reasoningEffort");
  if (!capabilities || !effort || !selection.options) return selection;
  const descriptor = capabilities.optionDescriptors?.find(({ id }) => id === "reasoningEffort");
  const value =
    descriptor?.type === "select" ? resolveDescriptorChoiceValue(descriptor, effort) : undefined;
  if (value === effort) return selection;
  const options = selection.options.filter(({ id }) => id !== "reasoningEffort");
  if (value) options.push({ id: "reasoningEffort", value });
  return createModelSelection(selection.instanceId, selection.model, options);
}

export function normalizeSelectionOptions(
  selection: ModelSelection,
  driver: string | undefined,
  capabilities: ModelCapabilities | null | undefined,
  current?: ModelSelection | null,
): ModelSelection {
  if (!capabilities || driver === "antigravity") return selection;
  let selections = selection.options;
  // An ACP provider choice can select the entire catalog. Restoring another model's saved
  // provider would switch back before the agent can load the picked model.
  if (
    driver === "acpRegistry" &&
    current?.instanceId === selection.instanceId &&
    current.model !== selection.model
  ) {
    const provider = getModelSelectionStringOptionValue(current, "provider");
    const selector = capabilities.optionDescriptors?.find(({ id }) => id === "provider");
    if (selector?.type === "select") {
      const withoutProvider = selections?.filter(({ id }) => id !== "provider");
      selections =
        provider && selector.options.some(({ id }) => id === provider)
          ? [...(withoutProvider ?? []), { id: "provider", value: provider }]
          : withoutProvider;
    }
  }
  if (!selections?.length) {
    return selection.options?.length
      ? { instanceId: selection.instanceId, model: selection.model }
      : selection;
  }
  if (driver === "codex") {
    const saved = getModelSelectionStringOptionValue(selection, "serviceTier");
    const tier = capabilities.optionDescriptors?.find(({ id }) => id === "serviceTier");
    const wantsFast =
      saved === "fast" ||
      saved === "priority" ||
      (saved === undefined && getModelSelectionBooleanOptionValue(selection, "fastMode"));
    if (wantsFast && tier?.type === "select" && !tier.options.some(({ id }) => id === saved)) {
      const fast =
        tier.options.find(({ id }) => id === "fast" || id === "priority") ??
        tier.options.find(({ label }) => label === "Fast");
      if (fast) {
        selections = [
          ...selections.filter(({ id }) => id !== "serviceTier"),
          { id: "serviceTier", value: fast.id },
        ];
      }
    }
  }
  const options = buildExplicitProviderOptionSelectionsFromDescriptors(
    getProviderOptionDescriptors({ caps: capabilities, selections }),
    selections,
  );
  return options
    ? { ...selection, options }
    : { instanceId: selection.instanceId, model: selection.model };
}

/** A model picker's pick: re-picking the current model keeps its options, another model keeps only an ACP provider choice. */
export function pickModelSelection(
  current: ModelSelection | null | undefined,
  instanceId: ProviderInstanceId,
  model: string,
  entries: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly driverKind: string;
    readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
  }> = [],
): ModelSelection {
  if (current?.instanceId === instanceId && current.model === model) return current;
  const entry = entries.find((candidate) => candidate.instanceId === instanceId);
  return normalizeSelectionOptions(
    createModelSelection(instanceId, model),
    entry?.driverKind,
    entry?.models.find(({ slug }) => slug === model)?.capabilities,
    current,
  );
}

export function resolvePromptInjectedEffort(
  caps: ModelCapabilities,
  rawEffort: string | null | undefined,
): string | null {
  const trimmed = trimOrNull(rawEffort);
  if (!trimmed) return null;
  const descriptors = getProviderOptionDescriptors({ caps });
  for (const descriptor of descriptors) {
    if (descriptor.type === "select" && descriptor.promptInjectedValues?.includes(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

// Command names allow any token without a second slash.
export const SLASH_COMMAND_PATTERN = /^\/[^\s/]+(?:\s|$)/u;

/**
 * Before further lines, the first line's indentation belongs to the code or outline they form, so
 * only leading blank lines go. A slash command only runs at the very start, so it is never indented.
 */
export function trimMessageText(text: string): string {
  const trimmed = text.replace(/^\s*\n/u, "").trimEnd();
  const body = trimmed.trimStart();
  return trimmed.includes("\n") && !SLASH_COMMAND_PATTERN.test(body) ? trimmed : body;
}

export function applyClaudePromptEffortPrefix(
  text: string,
  effort: string | null | undefined,
): string {
  const trimmed = trimMessageText(text);
  // Prefixing slash commands prevents Claude invocation.
  if (!trimmed || effort !== "ultrathink" || SLASH_COMMAND_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.trimStart().startsWith("Ultrathink:")) {
    return trimmed;
  }
  return `Ultrathink:\n${trimmed}`;
}
