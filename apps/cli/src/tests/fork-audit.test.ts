import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { StateStore } from "@skill-flow/storage/state-store";
import { remote, gitRef } from "@skill-flow/integration/utils/fork-remote";
import { useSkillFlowSandbox } from "./test-helpers.js";

const installed = "1".repeat(40);
const base = "2".repeat(40);
const head = "3".repeat(40);
const tree = "4".repeat(40);
const community = "https://github.com/community/pstack.git";
const direct = { url: community, ref: "main", baseline: base };
const original = "git@private.example:team/pstack.git";

describe.sequential("read-only fork audit", () => {
  const sandbox = useSkillFlowSandbox();
  async function fixture(locator = original) {
    const root = sandbox.sandboxRoot;
    const store = new StateStore(sandbox.stateRoot);
    const state = await store.readState();
    const now = new Date().toISOString();
    const sourceId = "sample";
    state.manifest.sources.push({ id: sourceId, locator, canonicalLocator: locator, kind: "git",
      displayName: "pstack", enabled: true, createdAt: now, updatedAt: now });
    state.lockFile.sources[sourceId] = {
      sourceId, canonicalLocator: locator, localPath: path.join(root, "no-checkout"), leafIds: [],
      revision: { provider: "git", ref: "refs/tags/v1", commit: installed, capturedAt: now },
      versionMode: "pinned", resolvedVersion: "1.0.0",
    };
    state.preferences.pinnedSourceIds = [sourceId];
    await store.writeState(state);
    const preload = path.join(root, "api.mjs");
    await fs.writeFile(preload, `
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const json = value => Response.json(value);
  if (url.includes("denied")) return new Response(null,{status:403});
  if (url.endsWith("/plain/repo")) return json({fork:false});
  if (url.endsWith("/fork/repo")) return json({fork:true,
    parent:{clone_url:"${community}",default_branch:"main"},
    source:{clone_url:"https://github.com/ultimate/repo.git"}});
  if (url.endsWith("/api/v4/projects/a%2Fb%2Frepo")) return json({
    forked_from_project:{http_url_to_repo:"https://gitlab.com/team/root.git",default_branch:"main"}});
  if (url.endsWith("/api/v1/repos/org/tool")) return json({
    parent:{clone_url:"https://forge.example/org/core.git",default_branch:"main"}});
  if (url.includes("/git/trees/")) return json({sha:url.split("/").pop().split("?")[0],truncated:false,
    tree:[{type:"tree",path:"skills/example",sha:"${tree}"},
      {type:"tree",path:"skills/other",sha:url.includes("${base}") ? "${base}" : "${head}"}]});
  if (url.includes("/commits/")) return json({sha:url.split("/").pop(), tree:{sha:url.split("/").pop()}});
  throw Error("unmatched fixture");
};`);
    await fs.writeFile(path.join(root, "git"), `#!/bin/sh
case "$*" in
 *"ls-remote -- "*) ;;
 *) exit 98 ;;
esac
case "$*" in
 *denied*) echo "fixture-secret" >&2; exit 128 ;;
 *refs/tags/v1*) printf '%s\\t%s\\n' ${installed} refs/tags/v1 ${head} 'refs/tags/v1^{}' ;;
 *) printf '%s\\t%s\\n' ${head} refs/heads/main ;;
esac
`, { mode: 0o755 });
    const config = path.join(root, "audit.json");
    async function run(options?: Record<string, unknown>, code = 0, human = false) {
      if (options) {
        const text = JSON.stringify({ sourceId, locator, ...options });
        if (await fs.readFile(config, "utf8").catch(() => "") !== text) await fs.writeFile(config, text);
      }
      const r = spawnSync(process.execPath, ["--import", preload, "--import", "tsx", "src/cli.tsx",
        "audit", sourceId, ...(options ? ["--config", config] : []), ...(human ? [] : ["--json"])],
        { encoding: "utf8", timeout: 10000, cwd: path.resolve(import.meta.dirname, "../.."),
          env: { ...process.env, PATH: root + path.delimiter + process.env.PATH } });
      expect(r.status, r.stdout + r.stderr).toBe(code);
      expect(r.stderr + r.stdout).not.toContain("fixture-secret");
      if (human) return r.stdout;
      const output = JSON.parse(r.stdout);
      expect(output.ok).toBe(code !== 2);
      if (code === 3) {
        expect(output.meta.partial).toBe(true);
        expect(output.warnings).toContainEqual(expect.objectContaining({ code: "AUDIT_INCOMPLETE" }));
      }
      return output.data;
    }
    const snapshot = async () => Promise.all([store.manifestPath, store.lockPath, store.preferencesPath, store.collectionsPath, config]
      .map(async file => [await fs.readFile(file, "utf8"), (await fs.stat(file)).mtimeMs]));
    function desktop(fields: Record<string, unknown>, success = true) {
      const request = { protocolVersion: "1.0", command: "desktop-skills", requestId: "audit",
        payload: { op: "upstream", id: sourceId, ...fields } };
      const r = spawnSync(process.execPath, ["--import", preload, "--import", "tsx",
        "src/desktop-bridge.ts", "bridge", "--json"], {
        input: JSON.stringify(request), encoding: "utf8", timeout: 10000,
        cwd: path.resolve(import.meta.dirname, "../.."),
        env: { ...process.env, PATH: root + path.delimiter + process.env.PATH },
      });
      const output = JSON.parse(r.stdout);
      expect(output.ok, r.stderr + r.stdout).toBe(success);
      return output.data;
    }
    return { run, snapshot, desktop };
  }

  test("bridge edits and default CLI audits share trusted baselines without advancing them", async () => {
    const { run, desktop } = await fixture();
    const dir = path.join(sandbox.stateRoot, "upstreams");
    const file = path.join(dir, createHash("sha256").update("sample").digest("hex") + ".json");
    const row = { name: "docs", url: "https://github.com/vendor/skills.git", ref: "main", path: "skills/example" };
    await fs.mkdir(dir, { mode: 0o700 });
    await fs.writeFile(file, JSON.stringify({ sourceId: "sample", locator: original, upstream: direct,
      comparisons: [row] }), { mode: 0o600 });
    const partial = desktop({});
    expect(partial).toMatchObject({ verdict: "partial", incomplete: true, changed: 1, unknown: 1 });
    expect((await run(undefined, 3)).comparisons[0].baseline).toBeNull();
    const edit = { op: "saveUpstream", token: partial.token, name: row.name, ref: row.ref, url: row.url, baseline: head };
    expect(desktop(edit)).toEqual({ saved: true });
    const raw = await fs.readFile(file, "utf8");
    const cli = await run();
    expect(cli).toMatchObject({ verdict: "changed", incomplete: false,
      comparisons: [{ path: row.path, baseline: head, change: "unchanged" }] });
    expect(desktop({})).toMatchObject({ changed: 1, unknown: 0, subscription: cli.subscription });
    desktop(edit, false);
    expect(await fs.readFile(file, "utf8")).toBe(raw);
    await fs.writeFile(file, JSON.stringify({ sourceId: "sample", locator: original,
      upstream: { ...direct, url: "https://example.invalid/denied/tool.git" } }));
    expect(desktop({})).toMatchObject({ changed: 0, unknown: 1, incomplete: true, verdict: "unavailable" });
    expect((await run(undefined, 3)).verdict).toBe("unavailable");
    if (process.platform !== "win32") {
      await fs.chmod(dir, 0o777);
      desktop({}, false);
      await run(undefined, 2);
    }
  }, 30000);

  test("trusted local defaults, explicit override and fail-closed reads", async () => {
    const { run } = await fixture();
    const dir = path.join(sandbox.stateRoot, "upstreams");
    const file = path.join(dir, createHash("sha256").update("sample").digest("hex") + ".json");
    await fs.mkdir(dir, { mode: 0o700 });
    const config = { sourceId: "sample", locator: original, upstream: direct };
    await fs.writeFile(file, JSON.stringify(config), { mode: 0o600 });
    expect((await run()).verdict).toBe("changed");
    await fs.writeFile(file, "{");
    await run(undefined, 2);
    expect((await run({ upstream: { ...direct, baseline: head } })).verdict).toBe("unchanged");
    await fs.writeFile(file, JSON.stringify({ ...config, locator: "other" }));
    await run(undefined, 2);
    if (process.platform !== "win32") {
      await fs.writeFile(file, JSON.stringify(config));
      await fs.chmod(file, 0o666);
      await run(undefined, 2);
      await fs.rename(dir, dir + "-other");
      await fs.symlink(dir + "-other", dir);
      await run(undefined, 2);
    }
  }, 20000);

  test.each([
    ["changed", direct, [], 0],
    ["unchanged", { ...direct, baseline: head }, [], 0],
    ["partial", direct, [{ ...direct, name: "bad", path: "absent" }], 3],
    ["unavailable", { ...direct, url: "https://example.invalid/denied/tool.git" }, [], 3],
  ] as const)("audit verdict %s", async (verdict, upstream, comparisons, code) => {
    const { run } = await fixture();
    const options = { upstream, comparisons };
    const data = await run(options, code);
    expect(data.verdict).toBe(verdict);
    expect(data.incomplete).toBe(code === 3);
    if (verdict === "partial") {
      expect(data.upstream.change).toBe("changed");
      expect(data.comparisons[0].reason).toBe("subtree-unavailable");
    }
    expect(await run(options, code, true)).toContain("Audit: " + verdict);
  }, 20000);

  test("private fork, same release, separate Pin, upstream and two subtree pointers, no baseline advance", async () => {
    const { run, snapshot } = await fixture();
    const url = "https://github.com/vendor/skills.git";
    const options = { upstream: direct, comparisons: [
      { name: "community", ...direct, ref: "refs/tags/v1" },
      { name: "official", ...direct, url, path: "skills/example" },
      { name: "changed", ...direct, url, path: "skills/other" },
    ] };
    const result = await run(options);
    expect(result.subscription).toMatchObject({ installed, version: "1.0.0", versionMode: "pinned", pinnedInList: true });
    expect(result.relationship).toBe("explicit");
    expect(result.upstream).toMatchObject({ current: head, baseline: base, change: "changed" });
    expect(result.comparisons[0]).toMatchObject({ ref: "refs/tags/v1", current: head });
    expect(result.comparisons[1]).toMatchObject({ baselineTree: tree, currentTree: tree, change: "unchanged" });
    expect(result.comparisons[2].change).toBe("changed");
    const before = await snapshot();
    expect(await run(options)).toEqual(result);
    expect(await snapshot()).toEqual(before);
    const text = await run(options, 0, true);
    expect(text).toContain("Relationship explicit");
    expect(text).toContain("path=skills/example");
    expect(text).toContain("baseline=" + base);
  });

  test("one release label with a moved tag still reports the changed commit", async () => {
    const { run } = await fixture();
    const release = { ...direct, ref: "refs/tags/v1", baseline: installed };
    const result = await run({ upstream: release });
    expect(result.subscription).toMatchObject({ ref: release.ref, installed, version: "1.0.0" });
    expect(result.upstream).toMatchObject({ ref: release.ref, baseline: installed, current: head, change: "changed" });
  });

  test("discovers the direct parent, never seeds a baseline from HEAD, rejects stale bindings", async () => {
    const { run } = await fixture("https://github.com/fork/repo.git");
    const data = await run(undefined, 3);
    expect(data.relationship).toBe("native");
    expect(data.upstream).toMatchObject({ url: community, baseline: null, current: head, reason: "baseline-unknown" });
    expect((await run({ parentBaseline: direct })).upstream.change).toBe("changed");
    const stale = await run({ parentBaseline: { ...direct, ref: "old" } }, 3);
    expect(stale.reason).toBe("parent-changed");
    expect(stale.upstream.baseline).toBeNull();
  });

  test.each([
    ["git@gitlab.com:a/b/repo.git", "gitlab", "https://gitlab.com/team/root.git"],
    ["ssh://git@forge.example:2222/org/tool.git", "forgejo", "https://forge.example/org/core.git"],
  ])("discovers direct parent for %s", async (url, platform, expected) => {
    const { run } = await fixture(url);
    expect((await run({ platform }, 3)).upstream.url).toBe(expected);
  });

  test("unknown parent, denied pointer and unavailable subtree stay local to each observation", async () => {
    const { run } = await fixture("https://github.com/denied/repo.git");
    const data = await run({ comparisons: [
      { name: "missing", ...direct, path: "absent" },
      { name: "denied", ...direct, url: "https://example.invalid/denied/tool.git" },
      { name: "ok", ...direct, ref: head },
    ] }, 3);
    expect(data.reason).toBe("api-http-403");
    expect(data.comparisons.map((item: { reason: string | null }) => item.reason))
      .toEqual(["subtree-unavailable", "remote-unavailable", null]);
    expect(data.comparisons[2].current).toBe(head);
  });

  test("no baseline capture on denied or non-GitHub subtree reads", async () => {
    const { run } = await fixture();
    const row = { url: "https://example.invalid/team/tool.git", ref: "main" };
    const result = await run({ upstream: row, comparisons: [{ name: "other", ...row, baseline: base, path: "docs" }] }, 3);
    expect(result.upstream).toMatchObject({ baseline: null, current: head, change: "unknown" });
    expect(result.comparisons[0]).toMatchObject({ change: "unknown", reason: "subtree-api-unavailable" });
  });

  test("plain subscriptions and unavailable platform stay distinct", async () => {
    const { run } = await fixture("https://github.com/plain/repo.git");
    expect(await run()).toMatchObject({ relationship: "none", upstream: null, incomplete: false });
    expect(await run({ platform: "git" }, 3)).toMatchObject({ relationship: "unknown", reason: "platform-unknown" });
  });

  test("rejects foreign configs, duplicate names, credentials, traversal and invalid revisions", async () => {
    const { run } = await fixture();
    const row = { name: "one", ...direct };
    for (const options of [{ locator: "other" }, { comparisons: [row, row] },
      { upstream: { ...direct, url: "https://fixture-secret@example.invalid/org/repo" } },
      { comparisons: [{ ...row, path: "../a" }] }, { upstream: { ...direct, ref: "--upload-pack" } },
      { upstream: { ...direct, baseline: "latest" } }]) expect(await run(options, 2)).toBeNull();
    expect(remote("git@gitlab.com:a/b/c.git").project).toBe("a/b/c");
    expect(() => remote("git@gitlab.com:../a/repo.git")).toThrow();
    expect(gitRef("feature/main")).toBe("refs/heads/feature/main");
  });
});
