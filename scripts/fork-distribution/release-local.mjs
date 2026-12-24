import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { github, publishRelease, releaseAssets } from "./publish.mjs";

const usage = "Usage: release-local.mjs <version> (--notes <file> | --dry-run) [--commit <sha>]";
const repository = "dca123/t3code";
const remoteUrl = `https://github.com/${repository}.git`;
const repoRoot = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
const home = NodeOS.homedir();
// SHA-1 of the personal Apple Development certificate; mac.mjs pins the same one by SHA-256.
const signingIdentity = "27707429A03B66D450168A8785E2ABFE133067FB";
const cacheRoot = NodePath.join(home, "Library/Caches/t3-fork-release");

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function output(command, args, options = {}) {
  return NodeChildProcess.execFileSync(command, args, { encoding: "utf8", ...options }).trim();
}

function run(command, args, options = {}) {
  NodeChildProcess.execFileSync(command, args, { stdio: "inherit", ...options });
}

function step(message) {
  console.log(`\n[fork-release] ${message}`);
}

function parseArgs() {
  const { values, positionals } = NodeUtil.parseArgs({
    allowPositionals: true,
    options: {
      notes: { type: "string" },
      commit: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const [version] = positionals;
  requireThat(
    positionals.length === 1 && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version),
    usage,
  );
  requireThat(values["dry-run"] !== (values.notes !== undefined), usage);
  const notes = values.notes && NodeFS.readFileSync(values.notes, "utf8").trim();
  requireThat(values["dry-run"] || notes, "Release notes are empty");
  return {
    version,
    notes,
    commit: values.commit,
    dryRun: values["dry-run"],
  };
}

function resolveCommit(requested, dryRun) {
  const main = output("git", ["ls-remote", remoteUrl, "refs/heads/main"]).split("\t")[0];
  const commit = requested ?? main;
  requireThat(/^[0-9a-f]{40}$/.test(commit), "Expected the full source commit SHA");
  requireThat(dryRun || commit === main, `Fork main is ${main}, not ${commit}`);
  if (commit === main) run("git", ["fetch", "--quiet", remoteUrl, commit], { cwd: repoRoot });
  return commit;
}

function takeLock() {
  NodeFS.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const lock = NodePath.join(cacheRoot, "lock");
  // lockf holds the lock on its inherited descriptor, so a crash or reboot releases it.
  const fd = NodeFS.openSync(lock, "a", 0o600);
  const { status } = NodeChildProcess.spawnSync("/usr/bin/lockf", ["-s", "-t", "0", "3"], {
    stdio: ["ignore", "inherit", "inherit", fd],
  });
  requireThat(status === 0, "Another local fork release is running");
}

function checkSigner() {
  const identities = output("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]);
  requireThat(
    identities.includes(signingIdentity),
    "This Mac does not have the fork signing key. See docs/operations/03_release.md",
  );
}

function prepareCheckout(dir, commit) {
  if (NodeFS.existsSync(dir)) {
    requireThat(
      output("git", ["rev-parse", "HEAD"], { cwd: dir }) === commit &&
        output("git", ["status", "--porcelain"], { cwd: dir }) === "",
      `Release checkout is not clean at ${commit}: ${dir}`,
    );
    return;
  }
  run("git", ["worktree", "prune"], { cwd: repoRoot });
  run("git", ["worktree", "add", "--quiet", "--detach", dir, commit], { cwd: repoRoot });
}

function versionAtLeast(actual, minimum) {
  const [left, right] = [actual, minimum].map((value) => value.split(".").map(Number));
  for (let i = 0; i < 3; i += 1) {
    if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) > (right[i] ?? 0);
  }
  return true;
}

function selectRust(checkout, env) {
  const metadata = JSON.parse(
    output(
      "cargo",
      [
        "metadata",
        "--locked",
        "--format-version=1",
        "--filter-platform=aarch64-apple-darwin",
        "--manifest-path=native/resource-monitor/Cargo.toml",
      ],
      { cwd: checkout, env, maxBuffer: 64 * 1024 ** 2 },
    ),
  );
  const minimum = metadata.packages
    .flatMap((entry) => (entry.rust_version ? [entry.rust_version] : []))
    .reduce((left, right) => (versionAtLeast(left, right) ? left : right), "0");
  const toolchains = output("rustup", ["toolchain", "list", "--quiet"], { env }).split("\n");
  const selected = toolchains.find((toolchain) => {
    const rustc = output("rustup", ["run", toolchain, "rustc", "--version"], { env });
    const targets = output("rustup", ["target", "list", "--installed", "--toolchain", toolchain], {
      env,
    });
    return (
      versionAtLeast(/^rustc (\d+\.\d+\.\d+) /.exec(rustc)?.[1] ?? "0", minimum) &&
      targets.split("\n").includes("aarch64-apple-darwin")
    );
  });
  requireThat(
    selected,
    `The build needs Rust ${minimum}. Run: rustup toolchain install ${minimum} --profile minimal`,
  );
  return selected;
}

function preparePnpm(checkout, env) {
  const { packageManager } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(checkout, "package.json"), "utf8"),
  );
  const version = /^pnpm@(\d+\.\d+\.\d+)/.exec(packageManager)?.[1];
  requireThat(version, `Unsupported package manager: ${packageManager}`);
  const prefix = NodePath.join(cacheRoot, `pnpm-${version}`);
  const bin = NodePath.join(prefix, "node_modules/.bin");
  if (!NodeFS.existsSync(NodePath.join(bin, "pnpm"))) {
    run("npm", ["install", "--no-audit", "--no-fund", "--prefix", prefix, `pnpm@${version}`], {
      cwd: cacheRoot,
      env,
    });
  }
  requireThat(
    output(NodePath.join(bin, "pnpm"), ["--version"], { cwd: checkout, env }) === version,
    `Expected pnpm ${version}`,
  );
  return bin;
}

function buildEnvironment(checkout) {
  const env = {
    HOME: home,
    USER: NodeOS.userInfo().username,
    TMPDIR: NodeOS.tmpdir(),
    LANG: "en_US.UTF-8",
    PATH: [
      NodePath.join(home, ".vite-plus/bin"),
      NodePath.join(home, ".cargo/bin"),
      "/opt/homebrew/bin",
      "/usr/bin:/bin:/usr/sbin:/sbin",
    ].join(":"),
  };
  env.PATH = `${preparePnpm(checkout, env)}:${env.PATH}`;
  env.RUSTUP_TOOLCHAIN = selectRust(checkout, env);
  return env;
}

function sign({ mac, checkout, handoff, release, version, commit, work }) {
  const staging = NodeFS.mkdtempSync(NodePath.join(work, "sign-"));
  try {
    const stage = NodePath.join(staging, "app");
    run(process.execPath, [mac, "prepare-local-handoff", handoff, version, commit, stage]);
    const [name] = NodeFS.readdirSync(stage);
    const app = NodePath.join(stage, name);
    run("/bin/bash", [
      NodePath.join(checkout, "scripts/fork-release/sign-mac.sh"),
      app,
      signingIdentity,
    ]);
    run(process.execPath, [mac, "package-signed", app, version, commit, release]);
  } finally {
    run("/usr/bin/trash", [staging]);
  }
}

async function main() {
  const { version, notes, commit: requested, dryRun } = parseArgs();
  takeLock();

  step("Checking the source, GitHub and the signing key");
  const api = github(output("gh", ["auth", "token"]));
  const commit = resolveCommit(requested, dryRun);
  const published = await api.read(`/releases/tags/v${version}`, true);
  if (published) {
    requireThat(
      published.target_commitish === commit,
      `v${version} is already published from ${published.target_commitish}`,
    );
    step(`Already published: ${published.html_url}`);
    return;
  }
  checkSigner();

  // Each finished stage is renamed into place, so a rerun resumes after the last complete one.
  const work = NodePath.join(cacheRoot, `${version}-${commit}`);
  NodeFS.mkdirSync(work, { recursive: true, mode: 0o700 });
  const checkout = NodePath.join(work, "checkout");
  const handoff = NodePath.join(work, "handoff");
  const release = NodePath.join(work, "release");
  const mac = NodePath.join(checkout, "scripts/fork-distribution/mac.mjs");

  step(`Preparing ${version} at ${commit}`);
  prepareCheckout(checkout, commit);
  if (!NodeFS.existsSync(release)) {
    if (!NodeFS.existsSync(handoff)) {
      const env = buildEnvironment(checkout);
      step(`Building with Rust ${env.RUSTUP_TOOLCHAIN}`);
      run("vp", ["install", "--frozen-lockfile"], { cwd: checkout, env });
      run("node", [mac, "build", version, handoff], { cwd: checkout, env });
    }
    step("Signing");
    sign({ mac, checkout, handoff, release, version, commit, work });
  }
  step("Verifying the signed release on this Mac");
  run(process.execPath, [mac, "verify-release", release, version, commit]);

  if (dryRun) {
    step(`Dry run complete; nothing published. Signed files: ${release}`);
    return;
  }
  step(`Publishing v${version}`);
  await publishRelease(api, {
    version,
    commit,
    notes,
    assets: await releaseAssets(release, version),
  });
  run("git", ["worktree", "remove", "--force", checkout], { cwd: repoRoot });
  run("/usr/bin/trash", [work]);
  step(`Published https://github.com/${repository}/releases/tag/v${version}`);
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
