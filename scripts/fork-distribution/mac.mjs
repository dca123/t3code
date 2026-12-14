import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const bundleId = "com.t3tools.t3code";
const releaseLeafSHA256 = "C7AEA8D6F678AF940F4362A4DA84E58CC5FF8804B8AD76DF95234CA3E96DDDA2";
const repoRoot = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
const feed = {
  provider: "github",
  owner: "dca123",
  repo: "t3code",
  releaseType: "release",
  updaterCacheDirName: "t3code-updater",
};
const repository = `${feed.owner}/${feed.repo}`;
const connectKeys = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
];

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function output(command, args) {
  return NodeChildProcess.execFileSync(command, args, { encoding: "utf8" }).trim();
}

function readYaml(file) {
  return JSON.parse(
    output("/usr/bin/ruby", [
      "-ryaml",
      "-rjson",
      "-e",
      "puts JSON.generate(YAML.safe_load(File.read(ARGV.fetch(0))))",
      file,
    ]),
  );
}

function readConnectEnv() {
  const example = NodeUtil.parseEnv(
    NodeFS.readFileSync(NodePath.join(repoRoot, ".env.example"), "utf8"),
  );
  return Object.fromEntries(
    connectKeys.map((key) => {
      const value = example[key]?.trim();
      requireThat(value, `Expected public ${key} in .env.example`);
      return [key, value];
    }),
  );
}

async function withAsar(archive, work) {
  const file = await NodeFSP.open(archive, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    const stats = await file.stat();
    requireThat(stats.isFile(), "Expected a regular app.asar");
    const read = async (size, offset) => {
      requireThat(offset + size <= stats.size, "Truncated app.asar");
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await file.read(buffer, 0, size, offset);
      requireThat(bytesRead === size, "Truncated app.asar");
      return buffer;
    };
    // ASAR stores a Chromium pickle for the header size, then a pickle containing a JSON index.
    const prefix = await read(16, 0);
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    requireThat(
      prefix.readUInt32LE(0) === 4 &&
        jsonSize > 0 &&
        jsonSize <= 16 * 1024 ** 2 &&
        headerSize === 8 + Math.ceil(jsonSize / 4) * 4 &&
        prefix.readUInt32LE(8) === headerSize - 4,
      "Invalid app.asar header",
    );
    const header = JSON.parse((await read(jsonSize, 16)).toString("utf8"));
    const entryAt = (path) => path.split("/").reduce((entry, name) => entry?.files?.[name], header);
    return await work({
      list: (path) => Object.keys(entryAt(path)?.files ?? {}),
      async readText(path, maxSize = 32 * 1024 ** 2) {
        const entry = entryAt(path);
        requireThat(
          entry &&
            !entry.unpacked &&
            !entry.link &&
            typeof entry.offset === "string" &&
            /^[0-9]+$/.test(entry.offset) &&
            Number.isSafeInteger(Number(entry.offset)) &&
            Number.isInteger(entry.size) &&
            entry.size > 0 &&
            entry.size <= maxSize,
          `Expected a packed ${path} in app.asar`,
        );
        return (await read(entry.size, 8 + headerSize + Number(entry.offset))).toString("utf8");
      },
    });
  } finally {
    await file.close();
  }
}

function includesLiteral(source, value) {
  return ['"', "'", "`"].some((quote) => source.includes(`${quote}${value}${quote}`));
}

async function verifyConnectConfig(asar) {
  const {
    T3CODE_CLERK_PUBLISHABLE_KEY: key,
    T3CODE_CLERK_JWT_TEMPLATE: template,
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: oauthClientId,
    T3CODE_RELAY_URL: relayUrl,
  } = readConnectEnv();
  const desktop = "apps/desktop/dist-electron";
  const preload = await asar.readText(`${desktop}/preload.cjs`);
  const configSource = /\bconnectConfig:\s*(\{[^{}]*\})/.exec(preload)?.[1];
  let config = null;
  if (configSource) {
    try {
      config = JSON.parse(configSource);
    } catch {
      throw new Error("Packaged desktop preload has an unreadable T3 Connect config");
    }
  }
  requireThat(
    NodeUtil.isDeepStrictEqual(config, {
      clerkPublishableKey: key,
      clerkJwtTemplate: template,
      relayUrl,
    }),
    "Packaged desktop preload is missing the official T3 Connect config",
  );
  requireThat(
    includesLiteral(await asar.readText(`${desktop}/main.cjs`), key),
    "Packaged desktop main is missing the official Clerk publishable key",
  );

  const server = "apps/server/dist";
  for (const file of asar.list(server)) {
    if (!file.endsWith(".mjs")) continue;
    const source = await asar.readText(`${server}/${file}`);
    if (
      source.includes("T3CODE_CLERK_CLI_OAUTH_CLIENT_ID") &&
      [key, oauthClientId, relayUrl].every((value) => includesLiteral(source, value))
    ) {
      return;
    }
  }
  throw new Error("Packaged server is missing the official T3 Connect OAuth config");
}

async function hashFile(file, algorithm, encoding) {
  const hash = NodeCrypto.createHash(algorithm);
  for await (const chunk of NodeFS.createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}

async function inScratch(prefix, work) {
  const dir = await NodeFSP.mkdtemp(prefix);
  try {
    return await work(dir);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

async function writeOutput(destination, work) {
  requireThat(
    !NodeFS.lstatSync(destination, { throwIfNoEntry: false }),
    `Output already exists: ${destination}`,
  );
  await inScratch(NodePath.join(NodePath.dirname(destination), ".fork-mac-"), async (staging) => {
    await work(staging);
    await NodeFSP.rename(staging, destination);
  });
}

function checkVersion(version) {
  requireThat(
    /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version),
    `Expected a stable MAJOR.MINOR.PATCH version, got ${version}`,
  );
}

function checkCommit(commit) {
  requireThat(/^[0-9a-f]{40}$/.test(commit), "Expected the full source commit SHA");
}

async function verifyApp(app, version, commit) {
  requireThat(
    app.endsWith(".app") && (await NodeFSP.lstat(app)).isDirectory(),
    `Expected an app bundle: ${app}`,
  );
  const contents = NodePath.join(app, "Contents");
  const info = JSON.parse(
    output("/usr/bin/plutil", [
      "-convert",
      "json",
      "-o",
      "-",
      NodePath.join(contents, "Info.plist"),
    ]),
  );
  requireThat(
    info.CFBundleIdentifier === bundleId,
    `Unexpected bundle ID: ${info.CFBundleIdentifier}`,
  );
  requireThat(
    info.CFBundleShortVersionString === version && info.CFBundleVersion === version,
    `Expected plist versions ${version}, got ${info.CFBundleShortVersionString} and ${info.CFBundleVersion}`,
  );
  const executable = info.CFBundleExecutable;
  requireThat(
    typeof executable === "string" &&
      executable === NodePath.basename(executable) &&
      !["", ".", ".."].includes(executable),
    "Invalid CFBundleExecutable",
  );
  const arch = output("/usr/bin/lipo", ["-archs", NodePath.join(contents, "MacOS", executable)]);
  requireThat(arch === "arm64", `Expected arm64 Mach-O, got ${arch}`);

  const resources = NodePath.join(contents, "Resources");
  const bakedFeed = readYaml(NodePath.join(resources, "app-update.yml"));
  requireThat(
    NodeUtil.isDeepStrictEqual(bakedFeed, feed),
    `Expected the stable ${repository} feed in app-update.yml`,
  );
  await withAsar(NodePath.join(resources, "app.asar"), async (asar) => {
    const packaged = JSON.parse(await asar.readText("package.json", 1024 ** 2));
    requireThat(
      packaged.version === version && packaged.buildVersion === version,
      `Expected packaged versions ${version}, got ${packaged.version} and ${packaged.buildVersion}`,
    );
    requireThat(
      typeof packaged.t3codeCommitHash === "string" &&
        /^[0-9a-f]{12,40}$/.test(packaged.t3codeCommitHash) &&
        commit.startsWith(packaged.t3codeCommitHash),
      `Expected packaged commit ${commit}, got ${packaged.t3codeCommitHash}`,
    );
    await verifyConnectConfig(asar);
    console.log(
      `Verified ${NodePath.basename(app)}: ${bundleId}, ${repository} stable, ${version}, ${arch}, ${packaged.t3codeCommitHash}, official T3 Connect config`,
    );
  });
}

async function signingLeafSHA256(app) {
  return inScratch(NodePath.join(NodeOS.tmpdir(), "fork-mac-leaf-"), async (scratch) => {
    const prefix = NodePath.join(scratch, "cert-");
    output("/usr/bin/codesign", ["--display", `--extract-certificates=${prefix}`, app]);
    const leaf = `${prefix}0`;
    if (!NodeFS.lstatSync(leaf, { throwIfNoEntry: false })) return null;
    return (await hashFile(leaf, "sha256", "hex")).toUpperCase();
  });
}

async function verifySignature(app) {
  const fingerprint = await signingLeafSHA256(app);
  requireThat(fingerprint !== null, "App is ad hoc signed; no leaf certificate");
  requireThat(fingerprint === releaseLeafSHA256, `Unexpected signing leaf SHA-256: ${fingerprint}`);
  output("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--all-architectures", app]);
  console.log(`Verified code signature: leaf SHA-256 ${releaseLeafSHA256}`);
}

async function extractApp(archive, dir) {
  output("/usr/bin/ditto", ["-x", "-k", archive, dir]);
  const entries = await NodeFSP.readdir(dir);
  requireThat(
    entries.length === 1 && entries[0].endsWith(".app"),
    "ZIP must contain exactly one top-level .app bundle",
  );
  return NodePath.join(dir, entries[0]);
}

function checkedOutCommit() {
  return NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
}

function verifyWorkflowContext(commit) {
  if (process.env.GITHUB_ACTIONS === "true") {
    requireThat(
      process.env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
        process.env.GITHUB_REPOSITORY === repository &&
        process.env.GITHUB_REF === "refs/heads/main" &&
        process.env.GITHUB_SHA === commit &&
        checkedOutCommit() === commit,
      "GitHub jobs require a manual dispatch from the fork's main at the checked-out commit",
    );
  }
}

function unsignedZipName(version, commit) {
  return `UNSIGNED-T3-Code-${version}-mac-arm64-${commit}.zip`;
}

async function verifyUnsignedApp(app, version, commit) {
  await verifyApp(app, version, commit);
  requireThat(
    (await signingLeafSHA256(app)) === null,
    "Expected an ad hoc app, not a certificate-signed app",
  );
  output("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--all-architectures", app]);
}

async function verifyArtifact(artifact, digest, names) {
  requireThat(/^[0-9a-f]{64}$/.test(digest), "Expected the producing job's artifact SHA-256");
  requireThat((await NodeFSP.lstat(artifact)).isFile(), "Expected a regular artifact ZIP");
  requireThat((await hashFile(artifact, "sha256", "hex")) === digest, "Artifact SHA-256 mismatch");
  requireThat(
    NodeUtil.isDeepStrictEqual(
      output("/usr/bin/unzip", ["-Z1", artifact]).split("\n").sort(),
      names,
    ),
    "Unexpected artifact entries for this version and commit",
  );
}

async function extractArtifactFile(artifact, name, dir) {
  const file = NodePath.join(dir, name);
  const fd = await NodeFSP.open(file, "wx", 0o600);
  try {
    NodeChildProcess.execFileSync("/usr/bin/unzip", ["-p", artifact, name], {
      stdio: ["ignore", fd.fd, "inherit"],
    });
  } finally {
    await fd.close();
  }
  return file;
}

async function stageUnsignedApp(archive, receipt, version, commit, destination) {
  const sum = await hashFile(archive, "sha256", "hex");
  requireThat(
    receipt === `${sum}  ${unsignedZipName(version, commit)}`,
    "Unsigned app ZIP does not match SHA256SUMS",
  );
  await writeOutput(destination, async (staging) => {
    await verifyUnsignedApp(await extractApp(archive, staging), version, commit);
  });
  console.log(`Verified unsigned app ZIP SHA-256 ${sum}`);
}

async function prepareLocalHandoff(handoff, version, commit, destination) {
  verifyWorkflowContext(commit);
  const name = unsignedZipName(version, commit);
  const entries = await NodeFSP.readdir(handoff, { withFileTypes: true });
  requireThat(
    entries.every((entry) => entry.isFile()) &&
      NodeUtil.isDeepStrictEqual(entries.map((entry) => entry.name).sort(), ["SHA256SUMS", name]),
    "Expected only the unsigned app ZIP for this version and commit and its SHA256SUMS file",
  );
  const receipt = await NodeFSP.readFile(NodePath.join(handoff, "SHA256SUMS"), "utf8");
  await stageUnsignedApp(
    NodePath.join(handoff, name),
    receipt.trim(),
    version,
    commit,
    destination,
  );
}

async function prepareHandoff(download, digest, version, commit, destination) {
  verifyWorkflowContext(commit);
  const entries = await NodeFSP.readdir(download, { withFileTypes: true });
  requireThat(entries.length === 1 && entries[0].isFile(), "Expected one downloaded artifact ZIP");
  const artifact = NodePath.join(download, entries[0].name);
  const name = unsignedZipName(version, commit);
  const receipt = "SHA256SUMS";
  await verifyArtifact(artifact, digest, [receipt, name]);
  await inScratch(
    NodePath.join(NodePath.dirname(destination), ".fork-mac-zip-"),
    async (scratch) => {
      const archive = await extractArtifactFile(artifact, name, scratch);
      await stageUnsignedApp(
        archive,
        output("/usr/bin/unzip", ["-p", artifact, receipt]),
        version,
        commit,
        destination,
      );
      console.log(`Verified artifact SHA-256 ${digest}`);
    },
  );
}

async function build(version, destination) {
  const commit = checkedOutCommit();
  checkCommit(commit);
  verifyWorkflowContext(commit);
  for (const name of [".env", ".env.local"]) {
    requireThat(
      !NodeFS.lstatSync(NodePath.join(repoRoot, name), { throwIfNoEntry: false }),
      `Fork builds require a checkout without ${name}; use the public settings in .env.example`,
    );
  }

  const buildEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(CSC_|APPLE_|T3_FORK_SIGNING_|T3CODE_APPLE_|T3CODE_MACOS_PROVISIONING_PROFILE$|T3CODE_DESKTOP_)/.test(
          key,
        ) && !/^(T3CODE_(MOBILE|RELAY_CLIENT)|EXPO_PUBLIC|VITE_RELAY)_OTLP_/.test(key),
    ),
  );
  // electron-builder appends these CI build numbers to CFBundleVersion when set.
  for (const key of [
    "BUILD_NUMBER",
    "TRAVIS_BUILD_NUMBER",
    "APPVEYOR_BUILD_NUMBER",
    "CIRCLE_BUILD_NUM",
    "BUILD_BUILDNUMBER",
    "CI_PIPELINE_IID",
  ]) {
    delete buildEnv[key];
  }
  Object.assign(buildEnv, {
    ...readConnectEnv(),
    T3CODE_DESKTOP_UPDATE_REPOSITORY: repository,
    T3CODE_DESKTOP_SIGNED: "false",
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
  });
  await writeOutput(destination, async (staging) => {
    await inScratch(NodePath.join(NodeOS.tmpdir(), "fork-mac-build-"), async (scratch) => {
      // electron-builder omits app-update.yml for the macOS dir target.
      NodeChildProcess.execFileSync(
        process.execPath,
        [
          "scripts/build-desktop-artifact.ts",
          "--platform",
          "mac",
          "--arch",
          "arm64",
          "--target",
          "zip",
          "--build-version",
          version,
          "--output-dir",
          scratch,
        ],
        { cwd: repoRoot, env: buildEnv, stdio: "inherit" },
      );
      const archive = NodePath.join(scratch, `T3-Code-${version}-arm64.zip`);
      await inScratch(NodePath.join(scratch, "app-"), async (unpacked) => {
        await verifyUnsignedApp(await extractApp(archive, unpacked), version, commit);
      });
      const name = unsignedZipName(version, commit);
      const handoff = NodePath.join(staging, name);
      await NodeFSP.copyFile(archive, handoff);
      await NodeFSP.writeFile(
        NodePath.join(staging, "SHA256SUMS"),
        `${await hashFile(handoff, "sha256", "hex")}  ${name}\n`,
      );
    });
  });
}

async function releaseManifest(zip, version) {
  const name = NodePath.basename(zip);
  const stats = await NodeFSP.lstat(zip);
  const { size } = stats;
  requireThat(
    stats.isFile() && size > 0 && size < 2 * 1024 ** 3,
    "Expected a regular ZIP under the GitHub Releases 2 GiB asset limit",
  );
  const sha512 = await hashFile(zip, "sha512", "base64");
  return { version, files: [{ url: name, sha512, size }], path: name, sha512 };
}

function releaseZipName(version) {
  return `T3-Code-${version}-mac-arm64.zip`;
}

function releaseNames(version) {
  return [releaseZipName(version), "latest-mac.yml"];
}

async function prepareRelease(artifact, digest, version, commit, destination) {
  verifyWorkflowContext(commit);
  const names = releaseNames(version);
  await verifyArtifact(artifact, digest, names);
  await writeOutput(destination, async (dir) => {
    for (const name of names) await extractArtifactFile(artifact, name, dir);
  });
}

async function verifyRelease(dir, version, commit) {
  const entries = (await NodeFSP.readdir(dir)).sort();
  const name = releaseZipName(version);
  requireThat(
    NodeUtil.isDeepStrictEqual(entries, releaseNames(version)),
    "Release directory must contain only the signed ZIP and latest-mac.yml",
  );
  const zip = NodePath.join(dir, name);
  const manifest = readYaml(NodePath.join(dir, "latest-mac.yml"));
  requireThat(
    NodeUtil.isDeepStrictEqual(manifest, await releaseManifest(zip, version)),
    "latest-mac.yml does not match the expected ZIP name, version, size and SHA-512",
  );
  await inScratch(NodePath.join(NodeOS.tmpdir(), "fork-mac-app-"), async (scratch) => {
    const app = await extractApp(zip, scratch);
    await verifyApp(app, version, commit);
    await verifySignature(app);
  });
}

async function packageSigned(app, version, commit, destination) {
  await verifyApp(app, version, commit);
  await verifySignature(app);
  await writeOutput(destination, async (dir) => {
    const zip = NodePath.join(dir, releaseZipName(version));
    output("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip]);
    const {
      files: [{ url, sha512, size }],
    } = await releaseManifest(zip, version);
    await NodeFSP.writeFile(
      NodePath.join(dir, "latest-mac.yml"),
      `version: ${version}\nfiles:\n  - url: ${url}\n    sha512: ${sha512}\n    size: ${size}\npath: ${url}\nsha512: ${sha512}\n`,
    );
    await verifyRelease(dir, version, commit);
  });
}

async function main([command, ...args]) {
  if (command === "prepare-release" && args.length === 5) {
    const [artifact, digest, version, commit, dir] = args;
    checkVersion(version);
    checkCommit(commit);
    await prepareRelease(
      NodePath.resolve(artifact),
      digest,
      version,
      commit,
      NodePath.resolve(dir),
    );
    return;
  }
  requireThat(
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Signing runs without workspace dependencies.
    NodeOS.platform() === "darwin" && NodeOS.arch() === "arm64",
    "Run with arm64 Node on macOS",
  );
  if (command === "build" && args.length === 2) {
    const [version, dir] = args;
    checkVersion(version);
    await build(version, NodePath.resolve(dir));
    return;
  }
  if (command === "prepare-local-handoff" && args.length === 4) {
    const [handoff, version, commit, dir] = args;
    checkVersion(version);
    checkCommit(commit);
    await prepareLocalHandoff(NodePath.resolve(handoff), version, commit, NodePath.resolve(dir));
    return;
  }
  if (command === "prepare-handoff" && args.length === 5) {
    const [download, digest, version, commit, dir] = args;
    checkVersion(version);
    checkCommit(commit);
    await prepareHandoff(
      NodePath.resolve(download),
      digest,
      version,
      commit,
      NodePath.resolve(dir),
    );
    return;
  }
  if (command === "package-signed" && args.length === 4) {
    const [app, version, commit, dir] = args;
    checkVersion(version);
    checkCommit(commit);
    verifyWorkflowContext(commit);
    await packageSigned(NodePath.resolve(app), version, commit, NodePath.resolve(dir));
    return;
  }
  if (command === "verify-release" && args.length === 3) {
    const [dir, version, commit] = args;
    checkVersion(version);
    checkCommit(commit);
    verifyWorkflowContext(commit);
    await verifyRelease(NodePath.resolve(dir), version, commit);
    return;
  }
  throw new Error(
    "Usage:\n  mac.mjs build <version> <new-handoff-dir>\n  mac.mjs prepare-local-handoff <handoff-dir> <version> <commit> <new-stage-dir>\n  mac.mjs prepare-handoff <download-dir> <sha256> <version> <commit> <new-stage-dir>\n  mac.mjs package-signed <app> <version> <commit> <new-release-dir>\n  mac.mjs prepare-release <artifact-zip> <sha256> <version> <commit> <new-release-dir>\n  mac.mjs verify-release <release-dir> <version> <commit>",
  );
}

await main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
