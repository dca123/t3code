import { describe, expect, it } from "vitest";
import { publishRelease } from "./publish.mjs";

const commit = "a".repeat(40);
const otherCommit = "b".repeat(40);
const tag = "v0.1.17";
const ref = `refs/tags/${tag}`;
const draft = { id: 17, tag_name: tag, target_commitish: commit, draft: true, prerelease: false };
const zip = { name: "T3-Code-0.1.17-mac-arm64.zip", size: 219, digest: `sha256:${"a".repeat(64)}` };
const manifest = { name: "latest-mac.yml", size: 47, digest: `sha256:${"b".repeat(64)}` };
const uploaded = (asset) => ({ ...asset, state: "uploaded" });
const matchingTag = { ref, object: { type: "commit", sha: commit } };

function fork({
  releases = [],
  existingTag = null,
  assets = [],
  readMain = () => commit,
  afterUpload = (asset) => asset,
} = {}) {
  let tagRef = existingTag;
  let latest = releases.find((release) => !release.draft && !release.prerelease) ?? null;
  const writes = [];
  const api = {
    async list(path) {
      if (path === "/releases") return [...releases];
      expect(path).toBe("/releases/17/assets");
      return [...assets];
    },
    async read(path) {
      if (path === "/git/ref/heads/main") return { object: { type: "commit", sha: readMain() } };
      if (path === `/git/ref/tags/${tag}`) return tagRef;
      if (path === "/releases/latest") return latest;
      expect(path).toBe("/releases/17");
      return releases.find((release) => release.id === 17);
    },
    async write(method, path, data) {
      writes.push({ method, path, data });
      if (path === "/releases") {
        const created = { id: 17, ...data };
        releases.push(created);
        return created;
      }
      if (path === "/git/refs") {
        tagRef = { ref: data.ref, object: { type: "commit", sha: data.sha } };
        return tagRef;
      }
      expect(path).toBe("/releases/17");
      const release = releases.find((release) => release.id === 17);
      Object.assign(release, data);
      if (!release.draft && data.make_latest === "true") latest = release;
      return release;
    },
    async upload(id, asset) {
      expect(id).toBe(17);
      const received = uploaded(asset);
      assets.push(afterUpload(received));
      return received;
    },
  };
  return {
    publish: () =>
      publishRelease(api, {
        version: "0.1.17",
        commit,
        notes: "What changed",
        assets: [zip, manifest],
      }),
    state: () => ({ tagRef, releases, latest, assets, writes }),
  };
}

describe("fork stable publication", () => {
  it("publishes a complete release at the exact source and leaves a published retry unchanged (MAC-PUB-1)", async () => {
    const repo = fork({
      releases: [{ id: 16, tag_name: "v0.1.16", draft: false, prerelease: false }],
    });
    await repo.publish();

    expect(repo.state()).toMatchObject({
      latest: { tag_name: tag, target_commitish: commit, draft: false, prerelease: false },
      tagRef: matchingTag,
      assets: [uploaded(zip), uploaded(manifest)],
      writes: expect.arrayContaining([
        {
          method: "POST",
          path: "/releases",
          data: expect.objectContaining({
            draft: true,
            make_latest: "false",
            body: "What changed",
          }),
        },
        { method: "PATCH", path: "/releases/17", data: { draft: false, make_latest: "true" } },
      ]),
    });
    const first = structuredClone(repo.state());
    await repo.publish();
    expect(repo.state()).toEqual(first);
  });

  it("completes a partial draft without replacing its asset or tag (MAC-PUB-2)", async () => {
    const repo = fork({
      releases: [{ ...draft }],
      existingTag: matchingTag,
      assets: [uploaded(zip)],
    });
    await repo.publish();

    expect(repo.state()).toMatchObject({
      latest: { tag_name: tag, draft: false },
      tagRef: matchingTag,
      assets: [uploaded(zip), uploaded(manifest)],
      writes: [
        { method: "PATCH", path: "/releases/17", data: { draft: false, make_latest: "true" } },
      ],
    });
  });

  it.each([
    [
      "rejects a tag pointing elsewhere (MAC-PUB-3)",
      { existingTag: { ...matchingTag, object: { type: "commit", sha: otherCommit } } },
      /refusing to move/,
    ],
    [
      "rejects a draft targeting a different commit (MAC-PUB-4)",
      { releases: [{ ...draft, target_commitish: otherCommit }] },
      /Conflicting release/,
    ],
    [
      "rejects a downgrade even if the higher stable release is not latest (MAC-PUB-5)",
      {
        releases: [
          { id: 16, tag_name: "v0.1.16", draft: false, prerelease: false },
          { id: 110, tag_name: "v0.1.100", draft: false, prerelease: false },
        ],
      },
      /downgrade from v0\.1\.100/,
    ],
    [
      "refuses to overwrite an existing manifest with a different digest (MAC-PUB-6)",
      { releases: [{ ...draft }], assets: [{ ...uploaded(manifest), digest: zip.digest }] },
      /Conflicting release asset latest-mac.yml/,
    ],
    [
      "rejects a published release with a missing asset instead of repairing it (MAC-PUB-7)",
      { releases: [{ ...draft, draft: false }], existingTag: matchingTag, assets: [uploaded(zip)] },
      /does not match the verified latest/,
    ],
    [
      "leaves a failed upload placeholder untouched (MAC-PUB-8)",
      { releases: [{ ...draft }], assets: [{ ...uploaded(zip), state: "starter", digest: null }] },
      /Conflicting release asset T3-Code/,
    ],
  ])("%s", async (_name, initial, error) => {
    const repo = fork(initial);
    const before = structuredClone(repo.state());
    await expect(repo.publish()).rejects.toThrow(error);
    expect(repo.state()).toEqual(before);
  });

  it("withholds the tag and publish when GitHub reports the wrong uploaded ZIP size (MAC-PUB-9)", async () => {
    const repo = fork({
      afterUpload: (asset) => (asset.name === zip.name ? { ...asset, size: 218 } : asset),
    });
    await expect(repo.publish()).rejects.toThrow(/Conflicting release asset T3-Code/);
    expect(repo.state()).toMatchObject({ releases: [{ draft: true }], tagRef: null, latest: null });
  });

  it("withholds the tag and publish when main advances during staging (MAC-PUB-10)", async () => {
    let main = commit;
    const repo = fork({
      readMain: () => main,
      afterUpload: (asset) => {
        main = otherCommit;
        return asset;
      },
    });
    await expect(repo.publish()).rejects.toThrow(/Fork main moved/);
    expect(repo.state()).toMatchObject({ releases: [{ draft: true }], tagRef: null, latest: null });
  });
});
