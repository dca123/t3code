// oxlint-disable effecttsgo/node-builtin-import -- Fingerprints avoid retaining Pi credentials between probes.
import * as NodeCrypto from "node:crypto";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { PiSettings } from "../settings.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";

import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { piHome, resolvePiAgentDir, piUsageReader, type PiUsageReaderEnv } from "./usage.ts";
import { PiMaintenanceResolver } from "./maintenance.ts";
import type { PiAdapterDriverEnv, PiExtensionFreeModels } from "./adapter.ts";
import { PiProviderCapabilities } from "./capabilities.ts";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import { watchDirectoryPath } from "@t3tools/shared/watchDirectoryReplacements";
import { EMPTY_PI_MODEL_CAPABILITIES, piDefaultThinkingLevel } from "./modelCapabilities.ts";
import { readRecommendedThinking } from "./recommendedThinking.ts";
import { findCatalogModel } from "@t3tools/shared/model";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialPiProviderSnapshot,
  checkPiProviderStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

const decodePiSettings = Schema.decodeSync(PiSettings);

const modelCache = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optionalKey(Schema.String),
      reasoning: Schema.optionalKey(Schema.Boolean),
      thinkingLevelMap: Schema.optionalKey(Schema.Unknown),
      serviceTiers: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});
const decodeModelCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...modelCache.fields,
      fastModelIds: Schema.optionalKey(Schema.Array(Schema.String)),
      fastMode: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);
const decodeConfig = Schema.decodeUnknownEffect(fromLenientJson(Schema.Unknown));
const decodeModelsStore = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, modelCache)),
);

const piCatalogChanges = Effect.fnUntraced(function* (environment: NodeJS.ProcessEnv) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = piHome(environment, yield* HostProcess.HomeDirectory, yield* HostProcess.Platform);
  const agentDir = resolvePiAgentDir(environment, home, path);
  const files = ["models.json", "models-store.json", "settings.json"].map((name) =>
    path.join(agentDir, name),
  );
  // Probes can rewrite their inputs, including cache timestamps, on every launch.
  const inventories = new Map<string, string>();
  const catalogFiles = Effect.gen(function* () {
    const entries = yield* fs.readDirectory(agentDir).pipe(Effect.orElseSucceed(() => []));
    const candidates = new Set([...files, ...inventories.keys()]);
    for (const name of entries) {
      if (name.endsWith("-models.json")) candidates.add(path.join(agentDir, name));
    }
    return candidates;
  });
  const isCatalog = (file: string) => files.includes(file) || file.endsWith("-models.json");
  const catalogChanged = Effect.fnUntraced(function* (file: string) {
    const store = path.basename(file) === "models-store.json";
    const inventory = yield* fs.readFileString(file).pipe(
      Effect.flatMap((contents) => {
        const json = contents.trim();
        if (store) return decodeModelsStore(json);
        if (!file.endsWith("-models.json")) return decodeConfig(json);
        return decodeModelCache(json).pipe(
          Effect.map(({ models, fastModelIds, fastMode }) => ({
            models: models.toSorted((a, b) => a.id.localeCompare(b.id)),
            fastModelIds: fastModelIds?.toSorted(),
            fastMode,
          })),
        );
      }),
      Effect.map((value) => {
        const data =
          path.basename(file) === "settings.json" ? stableStringify(value) : JSON.stringify(value);
        // Pi creates an empty store on its first offline launch.
        return store && data === "{}" ? null : NodeCrypto.hash("sha256", data);
      }),
      Effect.catchTags({
        PlatformError: (error) =>
          Effect.succeed(error.reason._tag === "NotFound" ? null : undefined),
      }),
      Effect.orElseSucceed(() => undefined),
    );
    if (inventory === null) return inventories.delete(file);
    if (inventory === undefined || inventories.get(file) === inventory) return false;
    inventories.set(file, inventory);
    return true;
  });

  const watchFiles = (dir: string, matches: (file: string) => boolean) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const changes = fs
          .watch(dir, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
          .pipe(
            Stream.filter((event) => matches(path.resolve(dir, event.path))),
            Stream.as(undefined),
            Stream.ignore,
          );
        return Stream.merge(changes, Stream.fromEffect(Deferred.await(ready)), {
          haltStrategy: "left",
        });
      }),
    );
  const linkedChanges = Stream.unwrap(
    Effect.gen(function* () {
      const directory = yield* fs.realPath(agentDir).pipe(Effect.orElseSucceed(() => agentDir));
      const targets = new Set<string>();
      for (const file of yield* catalogFiles) {
        const target = yield* fs.realPath(file).pipe(
          Effect.catch(() => resolveSymlinkTarget(path.join(directory, path.basename(file)))),
          Effect.orElseSucceed(() => undefined),
        );
        if (target && target !== path.join(directory, path.basename(file))) targets.add(target);
      }
      const directories = new Set(Array.from(targets, (target) => path.dirname(target)));
      return Stream.mergeAll(
        Array.from(directories, (dir) =>
          watchDirectoryPath(
            dir,
            watchFiles(dir, (file) => targets.has(file)),
            Effect.succeed(false),
          ),
        ),
        { concurrency: "unbounded" },
      );
    }),
  );
  const scanCatalog = Effect.gen(function* () {
    const changed = yield* Effect.forEach(yield* catalogFiles, catalogChanged);
    return changed.some(Boolean);
  });
  let first = yield* fs.exists(agentDir).pipe(Effect.orElseSucceed(() => false));
  if (first) yield* scanCatalog;
  const watchCatalog = Stream.suspend(() => {
    let reattached = !first;
    first = false;
    return watchFiles(agentDir, isCatalog).pipe(
      Stream.switchMap(() => Stream.make(undefined).pipe(Stream.concat(linkedChanges))),
      // A write may be incomplete when the event arrives. Compare the whole burst, not its last file.
      Stream.debounce("200 millis"),
      Stream.filterEffect(() =>
        scanCatalog.pipe(
          Effect.map((changed) => {
            const refresh = reattached || changed;
            reattached = false;
            return refresh;
          }),
        ),
      ),
    );
  });
  return watchDirectoryPath(agentDir, watchCatalog, Effect.succeed(false));
});

const DRIVER_KIND = ProviderDriverKind.make("pi");

export type PiDriverEnv =
  | PiAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ModelCatalog.ModelCatalog
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const PiDriver: ProviderDriver<PiSettings, PiDriverEnv, PiUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Pi",
    supportsMultipleInstances: true,
    liveCustomModelCapabilities: EMPTY_PI_MODEL_CAPABILITIES,
  },
  usage: piUsageReader,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => decodePiSettings({}),
  create: Effect.fn("PiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    // Pi runs extensions' session_start in its cwd; the server's cwd is $HOME on packaged desktop.
    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "pi-status-probe");
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    // Pi stores sessions under the user's agent directory, not a provider instance.
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies PiSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
        npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const extensionFreeModels = yield* Ref.make<PiExtensionFreeModels>({
      listed: undefined,
      rejected: new Set(),
    });
    const checkProvider = Effect.gen(function* () {
      yield* fileSystem.makeDirectory(probeCwd, { recursive: true }).pipe(Effect.ignore);
      return yield* checkPiProviderStatus(
        effectiveConfig,
        processEnv,
        probeCwd,
        host.compatibility,
        yield* readRecommendedThinking(processEnv),
        (listed) => Ref.set(extensionFreeModels, { listed, rejected: new Set<string>() }),
      );
    }).pipe(
      Effect.map(stampIdentity),
      Effect.provideService(ModelCatalog.ModelCatalog, modelCatalog),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<PiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialPiProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichPiSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi snapshot.",
            cause,
          }),
      ),
    );

    const defaultThinkingLevel = (model: string) =>
      snapshot.getSnapshot.pipe(
        Effect.map(({ models }) =>
          piDefaultThinkingLevel(findCatalogModel(models, model)?.capabilities),
        ),
      );
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(PiProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ createPiAdapter }) =>
        createPiAdapter({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
          defaultThinkingLevel,
          extensionFreeModels,
        }),
    });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makePiTextGeneration }) =>
          makePiTextGeneration(
            effectiveConfig,
            processEnv,
            host.compatibility,
            defaultThinkingLevel,
          ),
        ),
      ),
    });

    if (enabled) {
      yield* piCatalogChanges(processEnv).pipe(
        Stream.unwrap,
        Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
        Effect.forkScoped,
      );
    }

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverPiCommandsForCwd(effectiveConfig, processEnv, workspaceCwd).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER_KIND,
                      instanceId,
                      detail: "Failed to discover Pi workspace commands.",
                      cause,
                    }),
                ),
              ),
            ]).pipe(
              Effect.map(([machineSnapshot, commands]) => ({
                ...machineSnapshot,
                ...commands,
                slashCommandsPending: false,
              })),
            ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
