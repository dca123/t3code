import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { findCatalogModel } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type { PiSettings } from "../settings.ts";
import { PiDriver } from "./driver.ts";

const layerTest = Layer.mergeAll(
  TestProviderHost.layer({
    cwd: "/machine",
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
    runBackgroundWork: false,
  }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(ModelCatalog.ModelCatalog, {
    current: () => Effect.undefined,
    bundled: () => undefined,
    refreshInBackground: Effect.void,
  }),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP")),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const decodeRequest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encoder = new TextEncoder();
const personalSkill = {
  name: "skill:personal",
  source: "skill",
  sourceInfo: { scope: "user", path: "/home/.pi/agent/skills/personal/SKILL.md" },
};

const makePiSpawner = Effect.fnUntraced(function* (
  discovery: { readonly state?: unknown; readonly models?: ReadonlyArray<unknown> } = {},
) {
  const pendingCommand = yield* Deferred.make<void>();
  const launches: Array<ChildProcess.StandardCommand> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      assert.isTrue(ChildProcess.isStandardCommand(command));
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("Unexpected pipeline");
      launches.push(command);
      const version = command.args.includes("--version");
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const cwd = command.options.cwd;
      return ChildProcessSpawner.makeHandle({
        // Outside the valid PID range, so transport cleanup cannot signal a real process.
        pid: ChildProcessSpawner.ProcessId(999_999_999),
        exitCode: version ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : Effect.never,
        exitStatus: version
          ? Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) })
          : Effect.never,
        isRunning: Effect.succeed(!version),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) => {
          const request = decodeRequest(new TextDecoder().decode(chunk).trim());
          if (cwd === "/pending" && request.type === "get_commands") {
            return Deferred.succeed(pendingCommand, undefined).pipe(Effect.asVoid);
          }
          const failed = cwd === "/failed" && request.type === "get_commands";
          const data =
            request.type === "get_commands"
              ? {
                  commands: [
                    personalSkill,
                    ...(cwd?.endsWith("/pi-status-probe")
                      ? []
                      : [
                          {
                            name: `skill:${cwd?.slice(1)}`,
                            source: "skill",
                            sourceInfo: {
                              scope: "project",
                              path: `${cwd}/.agents/skills/SKILL.md`,
                            },
                          },
                          { name: `prompt-${cwd?.slice(1)}`, source: "prompt" },
                        ]),
                  ],
                }
              : request.type === "get_available_models"
                ? { models: discovery.models ?? [{ provider: "test", id: "model" }] }
                : request.type === "get_state"
                  ? (discovery.state ?? {})
                  : {};
          return Queue.offer(
            stdout,
            encoder.encode(
              `${JSON.stringify({ type: "response", id: request.id, success: !failed, data, ...(failed ? { error: "commands unavailable" } : {}) })}\n`,
            ),
          ).pipe(Effect.asVoid);
        }),
        stdout: version ? Stream.succeed(encoder.encode("pi 1.0.2\n")) : Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, launches, pendingCommand };
});

const create = (config: Partial<PiSettings> = {}, enabled = true, agentDir = "/isolated-pi") =>
  PiDriver.create({
    instanceId: ProviderInstanceId.make("pi-workspace-test"),
    displayName: "My Pi",
    accentColor: "#abcdef",
    environment: [{ name: "PI_CODING_AGENT_DIR", value: agentDir, sensitive: false }],
    enabled,
    config: { ...PiDriver.defaultConfig(), binaryPath: "custom-pi", ...config },
  });

it.layer(layerTest)("PiDriver workspace discovery", (it) => {
  it.effect(
    "ignores Pi's config rewrites but refreshes a linked store when its models change",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const agentDir = path.join(root, "agent");
        yield* fs.makeDirectory(agentDir);
        const store = path.join(agentDir, "models-store.json");
        const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const configEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
        const ready = yield* Deferred.make<void>();
        let id = "original";
        let checkedAt = 1;
        let settings = { defaultProvider: "test", defaultModel: "original" };
        const { spawner, launches } = yield* makePiSpawner({
          get models() {
            return [{ provider: "test", id }];
          },
        });
        const instance = yield* create({}, true, agentDir).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              readDirectory: (dir) =>
                dir === agentDir ? Effect.succeed(["models-store.json"]) : fs.readDirectory(dir),
              readFileString: (file) => {
                if (file === path.join(agentDir, "settings.json"))
                  return Effect.sync(() => JSON.stringify(settings));
                if (file === store)
                  return Effect.sync(() =>
                    JSON.stringify({ test: { checkedAt, models: [{ id }] } }),
                  );
                if (path.dirname(file) === agentDir) return Effect.succeed("{}");
                return fs.readFileString(file);
              },
              realPath: (file) =>
                Effect.succeed(file === store ? path.join(root, "target.json") : file),
              watch: (dir, options) =>
                Stream.suspend(() => {
                  options?.onReady?.();
                  if (dir !== root) return Stream.fromQueue(configEvents);
                  Deferred.doneUnsafe(ready, Effect.void);
                  return Stream.fromQueue(events);
                }),
            }),
          ),
        );
        yield* instance.snapshot.refresh;
        yield* Deferred.await(ready);
        const before = launches.length;
        const notify = Queue.offer(events, { _tag: "Update", path: "target.json" });
        checkedAt++;
        yield* notify;
        yield* TestClock.adjust("1 second");
        settings = { defaultModel: "original", defaultProvider: "test" };
        yield* Queue.offerAll(configEvents, [
          { _tag: "Update", path: "settings.json" },
          { _tag: "Update", path: "models.json" },
        ]);
        yield* TestClock.adjust("1 second");
        assert.equal(launches.length, before);
        const changes = yield* Stream.toQueue(instance.snapshot.streamChanges, { capacity: 1 });
        id = "added";
        yield* notify;
        yield* TestClock.adjust("1 second");
        assert.include(
          (yield* Queue.take(changes)).models.map((model) => model.slug),
          "test/added",
        );
      }),
  );

  it.effect("keeps each workspace's skills and commands separate from the machine catalog", () =>
    Effect.gen(function* () {
      const { spawner, launches } = yield* makePiSpawner();
      const instance = yield* create({ launchArgs: '--approve --skill "extra skill"' }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* instance.snapshot.refresh;
      assert.isDefined(instance.snapshotForCwd);
      const [first, second] = yield* Effect.all(
        [instance.snapshotForCwd!("/first"), instance.snapshotForCwd!("/second")],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        first.skills.map((skill) => skill.name),
        ["personal", "first"],
      );
      assert.deepEqual(
        second.skills.map((skill) => skill.name),
        ["personal", "second"],
      );
      assert.deepEqual(
        first.slashCommands.map((command) => command.name),
        ["compact", "prompt-first"],
      );
      const machine = yield* instance.snapshot.getSnapshot;
      assert.deepEqual(
        machine.skills.map((skill) => skill.name),
        ["personal"],
      );
      assert.deepEqual(
        machine.slashCommands.map((command) => command.name),
        ["compact"],
      );
      assert.equal(first.instanceId, instance.instanceId);
      assert.equal(first.displayName, "My Pi");
      assert.equal(first.accentColor, "#abcdef");
      assert.deepEqual(first.models, machine.models);
      const workspaceLaunch = launches.find((launch) => launch.options.cwd === "/first");
      assert.isDefined(workspaceLaunch);
      assert.equal(workspaceLaunch!.command, "custom-pi");
      assert.includeMembers(
        [...workspaceLaunch!.args],
        ["--approve", "--skill", "extra skill", "--no-session"],
      );
      assert.equal(workspaceLaunch!.options.env?.PI_CODING_AGENT_DIR, "/isolated-pi");
      // Discovery processes are stopped as soon as they answer, so neither may start Pi's
      // network refresh at launch.
      assert.isFalse(launches.some((launch) => launch.options.cwd === "/machine"));
      for (const isLaunch of [
        (cwd: string | undefined) => cwd?.endsWith("/pi-status-probe") === true,
        (cwd: string | undefined) => cwd === "/first",
      ]) {
        const discovery = launches.find(
          (launch) => isLaunch(launch.options.cwd) && launch.args.includes("--mode"),
        );
        assert.deepEqual(
          discovery?.args.filter((arg) => arg === "--offline"),
          ["--offline"],
        );
      }
    }),
  );

  it.effect.each([true, false])(
    "names the model Pi starts with instead of a separate default, known=%s",
    (known) =>
      Effect.gen(function* () {
        const { spawner } = yield* makePiSpawner({
          state: {
            thinkingLevel: "high",
            ...(known ? { model: { provider: "test", id: "model" } } : {}),
          },
          models: [
            { provider: "test", id: "model", name: "Test Model", reasoning: true },
            { provider: "other", id: "model", reasoning: true },
            { provider: "test", id: "other", reasoning: true },
          ],
        });
        const instance = yield* create().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* instance.snapshot.refresh;
        const snapshot = yield* instance.snapshot.getSnapshot;
        const alias = findCatalogModel(snapshot.models, "default");
        assert.deepEqual(
          [alias?.slug, alias?.name],
          known ? ["test/model", "Test Model"] : ["default", "Pi default"],
        );
        assert.deepEqual(
          snapshot.models.map((model) => [
            model.slug,
            (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
              descriptor.type === "select"
                ? descriptor.options.filter((option) => option.isDefault).map((option) => option.id)
                : [],
            ),
          ]),
          [
            ...(known ? [] : [["default", []]]),
            ["test/model", known ? ["high"] : []],
            ["other/model", []],
            ["test/other", []],
          ],
        );
      }),
  );
});

it.layer(layerTest)("PiDriver maintenance", (it) => {
  // Arch-style packages ship Pi's standalone release under /usr/lib and launch it from a
  // /usr/bin wrapper script; that build refuses `pi update --self`.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "does not offer `pi update --self` for a package-managed standalone release behind a wrapper",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-package-" });
        const releaseDir = path.join(root, "usr", "lib", "pi-coding-agent");
        const releaseBinary = path.join(releaseDir, "pi");
        yield* fileSystem.makeDirectory(path.join(releaseDir, "export-html"), { recursive: true });
        yield* fileSystem.writeFileString(releaseBinary, "#!/bin/sh\n");
        yield* fileSystem.chmod(releaseBinary, 0o755);
        const wrapper = path.join(root, "usr", "bin", "pi");
        yield* fileSystem.makeDirectory(path.dirname(wrapper), { recursive: true });
        yield* fileSystem.writeFileString(
          wrapper,
          `#!/bin/sh\nexport PI_SKIP_VERSION_CHECK=1\nexec ${releaseBinary} "$@"\n`,
        );
        yield* fileSystem.chmod(wrapper, 0o755);
        const { spawner } = yield* makePiSpawner();
        const instance = yield* create({ binaryPath: wrapper }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const capabilities = yield* instance.snapshot.resolveMaintenance();

        assert.isNull(capabilities.update);
      }).pipe(Effect.scoped),
  );
});
