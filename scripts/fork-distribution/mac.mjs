import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { extractFile } from "@electron/asar";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";

const bundleId = "com.t3tools.t3code";
const releaseLeafSHA256 = "C7AEA8D6F678AF940F4362A4DA84E58CC5FF8804B8AD76DF95234CA3E96DDDA2";
const repoRoot = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
const parseYaml = Schema.decodeUnknownSync(fromYaml(Schema.Unknown));
const feed = {
  provider: "github",
  owner: "dca123",
  repo: "t3code",
  releaseType: "release",
  updaterCacheDirName: "t3code-updater",
};
const repository = `${feed.owner}/${feed.repo}`;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function output(command, args) {
  return NodeChildProcess.execFileSync(command, args, { encoding: "utf8" }).trim();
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
  const bakedFeed = parseYaml(
    await NodeFSP.readFile(NodePath.join(resources, "app-update.yml"), "utf8"),
  );
  requireThat(
    NodeUtil.isDeepStrictEqual(bakedFeed, feed),
    `Expected the stable ${repository} feed in app-update.yml`,
  );
  const packaged = JSON.parse(
    extractFile(NodePath.join(resources, "app.asar"), "package.json").toString("utf8"),
  );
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
  console.log(
    `Verified ${NodePath.basename(app)}: ${bundleId}, ${repository} stable, ${version}, ${arch}, ${packaged.t3codeCommitHash}`,
  );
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

async function verifyArchive(archive, verify) {
  await inScratch(NodePath.join(NodeOS.tmpdir(), "fork-mac-app-"), async (scratch) => {
    output("/usr/bin/ditto", ["-x", "-k", archive, scratch]);
    const entries = await NodeFSP.readdir(scratch);
    requireThat(
      entries.length === 1 && entries[0].endsWith(".app"),
      "ZIP must contain exactly one top-level .app bundle",
    );
    await verify(NodePath.join(scratch, entries[0]));
  });
}

async function build(version, destination) {
  const commit = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  checkCommit(commit);
  if (process.env.GITHUB_ACTIONS === "true") {
    requireThat(
      process.env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
        process.env.GITHUB_REPOSITORY === repository &&
        process.env.GITHUB_REF === "refs/heads/main" &&
        process.env.GITHUB_SHA === commit,
      "GitHub builds require a manual dispatch from the fork's main at the checked-out commit",
    );
  }

  const buildEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(CSC_|APPLE_|T3_FORK_SIGNING_|T3CODE_APPLE_|T3CODE_MACOS_PROVISIONING_PROFILE$|T3CODE_DESKTOP_)/.test(
          key,
        ),
    ),
  );
  Object.assign(buildEnv, {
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
      await verifyArchive(archive, async (app) => {
        await verifyApp(app, version, commit);
        requireThat(
          (await signingLeafSHA256(app)) === null,
          "Expected an ad hoc app, not a certificate-signed app",
        );
      });
      const name = `UNSIGNED-T3-Code-${version}-mac-arm64-${commit}.zip`;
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

async function verifyRelease(dir, version, commit) {
  const entries = (await NodeFSP.readdir(dir)).sort();
  const name = releaseZipName(version);
  requireThat(
    NodeUtil.isDeepStrictEqual(entries, [name, "latest-mac.yml"]),
    "Release directory must contain only the signed ZIP and latest-mac.yml",
  );
  const zip = NodePath.join(dir, name);
  const manifest = parseYaml(await NodeFSP.readFile(NodePath.join(dir, "latest-mac.yml"), "utf8"));
  requireThat(
    NodeUtil.isDeepStrictEqual(manifest, await releaseManifest(zip, version)),
    "latest-mac.yml does not match the expected ZIP name, version, size and SHA-512",
  );
  await verifyArchive(zip, async (app) => {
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
  requireThat(
    HostProcess.Platform.defaultValue() === "darwin" &&
      HostProcess.Architecture.defaultValue() === "arm64",
    "Run with arm64 Node on macOS",
  );
  if (command === "build" && args.length === 2) {
    const [version, dir] = args;
    checkVersion(version);
    await build(version, NodePath.resolve(dir));
    return;
  }
  if (command === "package-signed" && args.length === 4) {
    const [app, version, commit, dir] = args;
    checkVersion(version);
    checkCommit(commit);
    await packageSigned(NodePath.resolve(app), version, commit, NodePath.resolve(dir));
    return;
  }
  if (command === "verify-release" && args.length === 3) {
    const [dir, version, commit] = args;
    checkVersion(version);
    checkCommit(commit);
    await verifyRelease(NodePath.resolve(dir), version, commit);
    return;
  }
  throw new Error(
    "Usage:\n  mac.mjs build <version> <new-handoff-dir>\n  mac.mjs package-signed <app> <version> <commit> <new-release-dir>\n  mac.mjs verify-release <release-dir> <version> <commit>",
  );
}

await main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
