import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeURL from "node:url";

const repository = "dca123/t3code";
const repoApi = `https://api.github.com/repos/${repository}`;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function stableVersion(tag) {
  const match = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(tag);
  return match?.slice(1).map(BigInt);
}

function compareVersions(left, right) {
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

export function github(token) {
  async function request(url, { method = "GET", headers, body, optional, download } = {}) {
    const response = await fetch(url, {
      method,
      redirect: download ? "follow" : "error",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...headers,
      },
      ...(body === undefined ? {} : { body, duplex: "half" }),
    });
    if (response.status === 404 && optional) return null;
    requireThat(response.ok, `GitHub ${method} ${new URL(url).pathname}: HTTP ${response.status}`);
    return download ? response.body : response.json();
  }

  return {
    read: (path, optional = false) => request(`${repoApi}${path}`, { optional }),
    async list(path) {
      const all = [];
      for (let page = 1; ; page += 1) {
        const results = await request(`${repoApi}${path}?per_page=100&page=${page}`);
        requireThat(Array.isArray(results), `Expected GitHub list at ${path}`);
        all.push(...results);
        if (results.length < 100) return all;
      }
    },
    write: (method, path, data) =>
      request(`${repoApi}${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }),
    upload: (id, asset) =>
      request(
        `https://uploads.github.com/repos/${repository}/releases/${id}/assets?name=${asset.name}`,
        {
          method: "POST",
          headers: { "Content-Type": asset.contentType, "Content-Length": String(asset.size) },
          body: NodeFS.createReadStream(asset.file),
        },
      ),
    download: (path) => request(`${repoApi}${path}`, { download: true }),
  };
}

function assertAsset(actual, expected) {
  requireThat(
    expected &&
      actual.name === expected.name &&
      actual.state === "uploaded" &&
      actual.size === expected.size &&
      actual.digest === expected.digest,
    `Conflicting release asset ${actual.name}: expected an uploaded asset with matching size and SHA-256`,
  );
}

async function checkAssets(api, id, expected) {
  const missing = new Map(expected.map((asset) => [asset.name, asset]));
  for (const actual of await api.list(`/releases/${id}/assets`)) {
    assertAsset(actual, missing.get(actual.name));
    missing.delete(actual.name);
  }
  return [...missing.values()];
}

export async function publishRelease(api, { version, commit, assets, notes }) {
  const tag = `v${version}`;
  const ref = `refs/tags/${tag}`;
  const target = stableVersion(tag);
  requireThat(target, `Expected a stable MAJOR.MINOR.PATCH version, got ${version}`);

  async function requireMain() {
    const main = await api.read("/git/ref/heads/main");
    requireThat(
      main.object.type === "commit" && main.object.sha === commit,
      "Fork main moved; dispatch a new build",
    );
  }

  async function requireStableFloor(releases) {
    const latest = await api.read("/releases/latest", true);
    if (latest)
      requireThat(
        stableVersion(latest.tag_name),
        `Unexpected stable latest tag: ${latest.tag_name}`,
      );
    for (const release of latest ? [...releases, latest] : releases) {
      if (release.draft || release.prerelease) continue;
      const current = stableVersion(release.tag_name);
      if (!current) continue;
      const order = compareVersions(current, target);
      requireThat(order <= 0, `Refusing to downgrade from ${release.tag_name} to ${tag}`);
      requireThat(
        order !== 0 || release.tag_name === tag,
        `Conflicting release tag ${release.tag_name} for ${version}`,
      );
    }
    return latest;
  }

  function assertTag(actual) {
    requireThat(
      actual.ref === ref && actual.object.type === "commit" && actual.object.sha === commit,
      `Tag ${tag} does not point directly to ${commit}; refusing to move it`,
    );
  }

  function assertRelease(release) {
    requireThat(
      Number.isSafeInteger(release.id) &&
        release.id > 0 &&
        release.tag_name === tag &&
        release.prerelease === false &&
        (release.draft === false ||
          (release.draft === true && release.target_commitish === commit)),
      `Conflicting release ${tag}`,
    );
  }

  await requireMain();
  const releases = await api.list("/releases");
  const latest = await requireStableFloor(releases);
  const matches = releases.filter((release) => release.tag_name === tag);
  requireThat(matches.length <= 1, `Multiple releases use ${tag}`);
  let [release] = matches;
  const existingTag = await api.read(`/git/ref/tags/${tag}`, true);
  if (existingTag) assertTag(existingTag);

  if (release) {
    assertRelease(release);
  } else {
    release = await api.write("POST", "/releases", {
      tag_name: tag,
      target_commitish: commit,
      name: tag,
      draft: true,
      prerelease: false,
      make_latest: "false",
      ...(notes === undefined ? {} : { body: notes }),
    });
    assertRelease(release);
    requireThat(release.draft, `Expected a draft release for ${tag}`);
  }

  const missing = await checkAssets(api, release.id, assets);
  if (!release.draft) {
    requireThat(
      existingTag && missing.length === 0 && latest?.id === release.id,
      `Published release ${tag} does not match the verified latest release`,
    );
    return;
  }

  for (const asset of missing) assertAsset(await api.upload(release.id, asset), asset);
  const path = `/releases/${release.id}`;
  const draft = await api.read(path);
  assertRelease(draft);
  requireThat(draft.draft && draft.id === release.id, `Draft ${tag} changed while staging assets`);
  requireThat(
    (await checkAssets(api, release.id, assets)).length === 0,
    `Draft ${tag} is missing verified assets`,
  );
  await requireStableFloor(await api.list("/releases"));

  const stagedTag = await api.read(`/git/ref/tags/${tag}`, true);
  if (stagedTag) {
    assertTag(stagedTag);
  } else {
    await requireMain();
    assertTag(await api.write("POST", "/git/refs", { ref, sha: commit }));
  }
  await requireMain();
  const published = await api.write("PATCH", path, { draft: false, make_latest: "true" });
  assertRelease(published);
  requireThat(
    !published.draft &&
      published.id === release.id &&
      (await api.read("/releases/latest")).id === release.id,
    `GitHub did not report ${tag} as the latest stable release`,
  );
}

async function localAsset(dir, name, contentType) {
  const file = NodePath.join(dir, name);
  const stat = await NodeFSP.lstat(file);
  requireThat(
    stat.isFile() && stat.size > 0 && stat.size < 2 * 1024 ** 3,
    `Invalid local release asset ${name}`,
  );
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(file)) hash.update(chunk);
  return { name, file, contentType, size: stat.size, digest: `sha256:${hash.digest("hex")}` };
}

export function releaseAssets(dir, version) {
  return Promise.all([
    localAsset(dir, `T3-Code-${version}-mac-arm64.zip`, "application/zip"),
    localAsset(dir, "latest-mac.yml", "application/yaml"),
  ]);
}

async function main() {
  const { GH_TOKEN: token, ...env } = process.env;
  const {
    GITHUB_ACTIONS,
    GITHUB_EVENT_NAME,
    GITHUB_REPOSITORY,
    GITHUB_REF,
    GITHUB_SHA: commit,
    GITHUB_RUN_ID: run,
    RUNNER_TEMP: temp,
    FORK_PUBLISH,
    FORK_BUILD_VERSION: version,
    SIGNED_ID: id,
    SIGNED_DIGEST: digest,
    SIGNED_ZIP_SHA256: zipSHA256,
    SIGNED_MANIFEST_SHA256: manifestSHA256,
  } = env;
  requireThat(
    GITHUB_ACTIONS === "true" &&
      GITHUB_EVENT_NAME === "workflow_dispatch" &&
      GITHUB_REPOSITORY === repository &&
      GITHUB_REF === "refs/heads/main" &&
      FORK_PUBLISH === "true" &&
      token,
    "Publication requires an opted-in manual workflow on the fork's main",
  );
  requireThat(
    version &&
      !version.startsWith("v") &&
      stableVersion(version) &&
      /^[0-9a-f]{40}$/.test(commit) &&
      /^[1-9][0-9]*$/.test(run) &&
      /^[1-9][0-9]*$/.test(id) &&
      [digest, zipSHA256, manifestSHA256].every((sha256) => /^[0-9a-f]{64}$/.test(sha256)) &&
      temp,
    "Missing or invalid verified artifact receipt",
  );
  const api = github(token);
  const endpoint = `/actions/artifacts/${id}`;
  const artifact = await api.read(endpoint);
  requireThat(
    String(artifact.id) === id &&
      artifact.expired === false &&
      artifact.digest === `sha256:${digest}` &&
      String(artifact.workflow_run?.id) === run &&
      artifact.workflow_run.head_sha === commit &&
      artifact.workflow_run.head_branch === "main",
    "GitHub artifact metadata does not match the verified artifact from this workflow run",
  );

  const scratch = await NodeFSP.mkdtemp(NodePath.join(temp, "fork-publish-"));
  try {
    const archive = NodePath.join(scratch, "signed.zip");
    const releaseDir = NodePath.join(scratch, "release");
    await NodeStreamPromises.pipeline(
      await api.download(`${endpoint}/zip`),
      NodeFS.createWriteStream(archive, { flags: "wx", mode: 0o600 }),
    );
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        NodeURL.fileURLToPath(new URL("./mac.mjs", import.meta.url)),
        "prepare-release",
        archive,
        digest,
        version,
        commit,
        releaseDir,
      ],
      { env, stdio: "inherit" },
    );
    const [zip, manifest] = await releaseAssets(releaseDir, version);
    requireThat(
      zip.digest === `sha256:${zipSHA256}` && manifest.digest === `sha256:${manifestSHA256}`,
      "Downloaded release files differ from the files verified by the signer",
    );
    await publishRelease(api, { version, commit, assets: [zip, manifest] });
    console.log(`Verified assets for https://github.com/${repository}/releases/tag/v${version}`);
  } finally {
    await NodeFSP.rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
