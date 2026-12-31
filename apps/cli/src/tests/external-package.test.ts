import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { StateStore } from "@skill-flow/storage/state-store";
import { useSkillFlowSandbox } from "./test-helpers.js";
import type { PackageConfig } from "../commands/package-config.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const helper = "Contents/Frameworks/ego Framework.framework/Versions/{version}/Helpers/ego-browser";
const disk = "0.6.5.39";
const running = "0.6.5.32";
const signal = '#!/bin/sh\necho unexpected > "$HOME/executed"\nexit 99';
const fake = `#!/bin/sh
echo "$*" >> "$HOME/calls"
case "$1" in
  list|ls) /bin/cat "$HOME/receipt" ;;
  outdated)
    [ "$*" = "outdated --cask --quiet ego-lite" ] || exit 98
    [ -f "$HOME/outdated" ] || exit 0
    case "$(/bin/cat "$HOME/outdated")" in
      yes) echo ego-lite; exit 1 ;;
      zero) echo ego-lite; exit 0 ;;
      empty) exit 1 ;;
      other) echo other-cask; exit 1 ;;
      extra) echo ego-lite; echo other-cask; exit 1 ;;
      blank) echo ego-lite; echo; exit 1 ;;
      padded) echo " ego-lite "; exit 1 ;;
      error) echo ego-lite; echo "Error: failed" >&2; exit 1 ;;
      wrong-code) echo ego-lite; exit 2 ;;
      signal) echo ego-lite; kill -TERM $$ ;;
      timeout) echo ego-lite; exec /bin/sleep 15 ;;
      *) exit 98 ;;
    esac ;;
  tool) if [ "$2" = list ]; then /bin/cat "$HOME/receipt"; exit; fi ;;
  install|upgrade|update) ;;
  *) exit 98 ;;
esac
case "$1 $2" in
  list*|ls*|outdated*) exit 0 ;;
esac
echo "$*" >> "$HOME/writes"
if [ -f "$HOME/refuse" ]; then exit 71; fi
if [ -f "$HOME/write-error" ]; then echo ego-lite; exit 1; fi
/bin/cp "$HOME/next" "$HOME/receipt"
if [ -f "$HOME/create" ]; then /bin/mv "$HOME/create" "$HOME/client/$(/usr/bin/basename "$(/usr/bin/readlink "$HOME/create")")"; fi
`;

describe.sequential("reviewed external package", () => {
  const sandbox = useSkillFlowSandbox();
  let home: string, bin: string, file: string, client: string, app: string;
  beforeEach(async () => {
    home = await fs.realpath(sandbox.sandboxRoot);
    bin = path.join(home, ".local/bin");
    file = path.join(home, ".config/skill-flow/packages/fixture.json");
    client = path.join(home, "client");
    app = path.join(home, "ego lite.app");
    for (const dir of [bin, path.dirname(file), client]) await fs.mkdir(dir, { recursive: true });
    for (const tool of ["uv", "npm", "brew"]) await fs.writeFile(path.join(bin, tool), fake, { mode: 0o755 });
    await fs.writeFile(path.join(home, "receipt"), "");
  });

  function cli(args: string[], code = 0, timeout = 10000) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.tsx", "external", "package", "fixture", "--json", ...args],
      { cwd: path.resolve(import.meta.dirname, "../.."), encoding: "utf8", timeout,
        env: { HOME: home, SKILL_FLOW_STATE_ROOT: sandbox.stateRoot, PATH: client } });
    expect(result.status, result.stderr + result.stdout).toBe(code);
    const out = JSON.parse(result.stdout);
    expect(out.ok).toBe(code === 0 || code === 3);
    return out.data;
  }
  async function document(config: PackageConfig) {
    const text = JSON.stringify(config);
    await fs.writeFile(file, text, { mode: 0o600 });
    return ["--review", sha(text)];
  }
  async function writes() {
    return (await fs.readFile(path.join(home, "writes"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  }
  async function unexecuted() {
    await expect(fs.stat(path.join(home, "executed"))).rejects.toMatchObject({ code: "ENOENT" });
  }
  function cask(): PackageConfig {
    return { package: "ego-lite", source: "ego-lite", manager: "brew", managerSha256: sha(fake),
      install: ["install", "--cask", "ego-lite"], update: ["upgrade", "--cask", "ego-lite"], check: ["list", "--cask", "--versions"],
      app: { path: app, bundleId: "fixture.ego", launcher: helper },
      cli: [{ entry: "codex", name: "ego-browser", roots: [client] }], skills: [] };
  }
  async function bundle(v = disk, id = "fixture.ego") {
    const launch = path.join(app, helper.replace("{version}", v));
    await fs.mkdir(path.dirname(launch), { recursive: true });
    await fs.writeFile(path.join(app, "Contents/Info.plist"), '<?xml version="1.0"?><plist version="1.0"><dict>' +
      '<key>CFBundleIdentifier</key><string>' + id + '</string><key>CFBundleShortVersionString</key><string>' + v + '</string></dict></plist>');
    await fs.writeFile(launch, signal, { mode: 0o755 });
    return launch;
  }

  test("Git documents reject arbitrary transports, revisions, package aliases and uv overrides", async () => {
    const fixture: PackageConfig = { manager:"uv", managerSha256:sha(fake), package:"fixture",
      source:"git+https://example.test/team/tool.git@stable", git:{module:"demo",commit:"a".repeat(40)},
      check:["tool","list","--show-paths"], install:[], update:[], skills:[],
      cli:[{entry:"shell",name:"tool",roots:[client]}] };
    await document(fixture);
    expect(cli([]).config.git).toEqual(fixture.git);
    for (const patch of [{source:"git+https://user:secret@example.test/tool.git@main"},
      {source:"git+https://example.test/tool.git"}, {source:"git+file:///tmp/../tool.git@main"},
      {source:"git+ext::cmd@main"}, {git:{module:"../tool",commit:"a".repeat(40)}},
      {git:{module:"demo",commit:"main"}}, {package:"another"}, {update:["tool","upgrade","fixture"]}]) {
      await document({...fixture,...patch});
      cli([], 4);
    }
    await expect(fs.stat(path.join(home, "calls"))).rejects.toMatchObject({code:"ENOENT"});
  });

  const recipes = [
    ["agent-reach", "agent-reach", "uv", "agent-reach"],
    ["lark", "@larksuite/cli", "npm", "lark-cli"],
    ["playwright", "@playwright/cli", "npm", "playwright-cli"],
    ["gws", "@googleworkspace/cli", "npm", "gws"],
    ["agent-browser", "agent-browser", "npm", "agent-browser"],
  ] as const;

  test.each(recipes)("%s uses only configuration for two entries and one install/update", async (_, name, manager, tool) => {
    const uv = manager === "uv";
    const source = uv ? "https://github.com/Panniantong/Agent-Reach/releases/latest/download/agent-reach.zip" : name;
    const config: PackageConfig = { manager, managerSha256: sha(fake), package: name, source,
      check: uv ? ["tool", "list", "--show-paths"] : ["ls", "-g", "--depth=0", "--json", "--long"],
      install: uv ? ["tool", "install", source] : ["install", "-g", name],
      update: uv ? ["tool", "upgrade", name] : ["update", "-g", name],
      cli: ["codex", "claude-code"].map(entry => ({ entry, name: tool, roots: [client] })), skills: [] };
    const review = await document(config);
    expect(cli([]).review).toBe(review[1]);
    await expect(fs.stat(path.join(home, "calls"))).rejects.toMatchObject({ code: "ENOENT" });
    await fs.writeFile(path.join(home, "receipt"), uv ? "" : '{"dependencies":{}}');
    const location = path.join(home, "package");
    await fs.mkdir(location);
    const launch = path.join(location, tool);
    await fs.writeFile(launch, signal, { mode: 0o755 });
    await fs.symlink(launch, path.join(home, "create"));
    const receipt = (v: string) => uv ? name + " v" + v + " (" + location + ")\n- " + tool + " (" + launch + ")" :
      JSON.stringify({ dependencies: { [name]: { version: v, path: location, bin: { [tool]: tool } } } });
    for (const action of ["install", "update"] as const) {
      const v = action === "install" ? "1.0" : "2.0";
      await fs.writeFile(path.join(home, "next"), receipt(v));
      const args = [...review, "--action", action];
      const plan = cli(args);
      expect(plan).toMatchObject({ args: config[action], source, executable: path.join(bin, manager) });
      expect(plan.confirmation).toBeTruthy();
      expect(await writes()).toHaveLength(action === "install" ? 0 : 1);
      const result = cli([...args, "--confirm", plan.confirmation]);
      expect(result.after.owner.version).toBe(v);
      expect(result.after.cli.map((x: { status: string }) => x.status)).toEqual(["located", "located"]);
      expect(result.after.cli[0].invocation).toBe("unverified");
    }
    expect(await writes()).toEqual([config.install.join(" "), config.update.join(" ")]);
    await unexecuted();
  });

  test("rejects an unreadable app identity without authorizing adoption", async () => {
    await bundle();
    await fs.writeFile(path.join(app, "Contents/Info.plist"), "invalid plist");
    const args = [...await document(cask()), "--action", "adopt"];
    expect(cli(args, 4)).toMatchObject({ reason: "app-identity-unverified", adoptionConsent: null });
    expect(await writes()).toEqual([]);
    await unexecuted();
  });

  const macBundleTest = test.runIf(process.platform === "darwin");

  macBundleTest("separate adoption, refusal, Air disk/runtime split, self-update, private Skill and data preservation", async () => {
    const launch = await bundle();
    const link = path.join(client, "ego-browser");
    await fs.symlink(launch, link);
    const data = path.join(home, "user-data");
    const snapshot = JSON.stringify({ profiles: ["a", "b"], spaces: [1, 2, 3, 4] });
    await fs.writeFile(data, snapshot);
    const cfg = cask();
    const store = new StateStore(sandbox.stateRoot);
    const state = await store.readState();
    const now = new Date().toISOString();
    for (const name of ["dynamic", "private-adaptation"]) {
      const dir = path.join(home, "skills", name);
      await fs.mkdir(dir, { recursive: true });
      const skillFilePath = path.join(dir, "SKILL.md");
      if (name !== "dynamic") await fs.writeFile(skillFilePath, "---\nname: " + name + "\ndescription: private\n---\nlocal");
      state.manifest.sources.push({ id: name, locator: dir, canonicalLocator: dir, displayName: name, kind: "local",
        enabled: true, createdAt: now, updatedAt: now });
      state.lockFile.leafInventory.push({ sourceId: name, id: name, absolutePath: dir, skillFilePath, valid: true,
        title: name, description: "fixture", linkName: name, relativePath: name, selectors: {}, contentHash: "test" });
      cfg.skills.push({ name, sourceId: name, leafId: name, private: name !== "dynamic", entry: "codex", roots: [path.dirname(dir)] });
    }
    await store.writeState(state);
    const previous = await store.readState();
    const review = [...await document(cfg), "--running-version", running];
    const args = [...review, "--action", "adopt"];
    const managed = "ego-lite " + disk;
    await fs.writeFile(path.join(home, "next"), managed);
    const stop = cli([...review, "--action", "install"], 4);
    expect(stop).toMatchObject({ reason: "unmanaged-app-needs-separate-consent", confirmation: null });
    expect(cli([...review, "--action", "update"], 4).confirmation).toBeNull();
    const plan = cli(args);
    expect(plan).toMatchObject({ args: ["install", "--cask", "--adopt", "ego-lite"], confirmation: null });
    expect(plan.adoptionConsent).toBeTruthy();
    cli([...args, "--confirm", plan.adoptionConsent], 2);
    expect(await writes()).toEqual([]);
    const refuse = path.join(home, "refuse");
    await fs.writeFile(refuse, "deny");
    const approve = [...args, "--consent-adopt", plan.adoptionConsent];
    expect(cli(approve, 1).result).toBe("command-failed");
    expect(await writes()).toEqual(["install --cask --adopt ego-lite"]);
    await fs.unlink(refuse);
    const adopted = cli(approve, 3);
    expect(adopted.after.app).toMatchObject({ disk, running, restartPending: true });
    expect(adopted.after.cli[0].status).toBe("located");
    expect(adopted.after.skills.map((x: { status: string }) => x.status)).toEqual(["guidance", "linked"]);
    expect(adopted.privateChanged).toBe(false);
    cli(approve, 4);
    const dynamic = path.join(home, "skills/dynamic/SKILL.md");
    await fs.writeFile(dynamic, "---\nname: dynamic\ndescription: default\nversion: 1\n---\n");
    const update = [...review, "--action", "update"];
    const current = cli(update, 3);
    expect(current).toMatchObject({ reason: "restart-pending", confirmation: null });
    expect(current.before.skills[0].status).toBe("linked");
    const next = await bundle("0.6.5.40");
    await fs.unlink(link);
    await fs.symlink(next, link);
    await fs.writeFile(dynamic, "---\nname: dynamic\ndescription: default\nversion: 2\n---\n");
    await fs.writeFile(path.join(home, "outdated"), "yes");
    const drift = cli(update, 4);
    expect(drift).toMatchObject({ reason: "disk-receipt-drift", confirmation: null });
    expect(drift.before.skills[0].lookup.selected.version).toBe("2");
    expect(await writes()).toEqual(Array(2).fill("install --cask --adopt ego-lite"));
    expect(await store.readState()).toEqual(previous);
    expect(await fs.readFile(data, "utf8")).toBe(snapshot);
    expect(await fs.readFile(path.join(home, "skills/private-adaptation/SKILL.md"), "utf8")).toContain("local");
    await unexecuted();
  });

  test("rejects forced actions, alternate executables, project recipes and symlinked documents", async () => {
    const config = cask();
    for (const change of [
      { manager: "sh" }, { install: ["install", "--cask", "--force", "ego-lite"] },
      { install: ["install", "--cask", "--adopt", "ego-lite"] },
      { update: ["uninstall", "--zap", "ego-lite"] }, { check: ["cleanup"] },
      { source: "https://example.invalid/skill" }, { package: "x;echo bad" },
      { check: ["list", "--cask", "--versions", "$(touch nope)"] },
    ]) {
      await document({ ...config, ...change } as PackageConfig);
      cli([], 4);
    }
    const review = await document(config);
    await fs.chmod(file, 0o644);
    cli(review, 4);
    await fs.chmod(file, 0o600);
    const remote = path.join(client, "recipe.json");
    await fs.rename(file, remote);
    await fs.symlink(remote, file);
    cli(review, 4);
    cli(["--action", "adopt", "--confirm", "bad"], 2);
    await expect(fs.stat(path.join(home, "calls"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  macBundleTest("invalidates a preview when registration, configuration, manager or actual CLI ownership changes", async () => {
    const config = cask();
    const review = await document(config);
    const launch = await bundle();
    const link = path.join(client, "ego-browser");
    await fs.symlink(launch, link);
    const args = [...review, "--action", "adopt"];
    const { adoptionConsent } = cli(args);
    expect(adoptionConsent).toBeTruthy();
    const apply = [...args, "--consent-adopt", adoptionConsent];
    await fs.writeFile(path.join(home, "receipt"), "ego-lite " + disk);
    cli(apply, 4);
    await fs.writeFile(path.join(home, "receipt"), "");
    await fs.appendFile(file, "\n");
    cli(apply, 4);
    await document(config);
    await fs.appendFile(launch, "\n# changed");
    cli(apply, 4);
    await fs.unlink(link);
    await fs.writeFile(link, signal, { mode: 0o755 });
    expect(cli(args, 4).reason).toBe("cli-ownership-unverified");
    cli(apply, 4);
    await fs.writeFile(path.join(bin, "brew"), signal, { mode: 0o755 });
    cli(apply, 4);
    expect(await writes()).toEqual([]);
    await unexecuted();
  });

  macBundleTest("no foreign bundle, redirected helper or broken manager can authorize adoption", async () => {
    const args = [...await document(cask()), "--action", "adopt"];
    await bundle(disk, "com.microsoft.VSCode");
    expect(cli(args, 4)).toMatchObject({ reason: "app-identity-unverified", adoptionConsent: null });
    const launch = await bundle();
    await fs.unlink(launch);
    await fs.writeFile(path.join(home, "alien"), signal, { mode: 0o755 });
    await fs.symlink(path.join(home, "alien"), launch);
    expect(cli(args, 4)).toMatchObject({ reason: "bundle-launcher-unverified", adoptionConsent: null });
    await fs.writeFile(path.join(home, "receipt"), "unexpected");
    expect(cli(args, 4).reason).toBe("registration-unverified");
    expect(await writes()).toEqual([]);
    await unexecuted();
  });

  test("postcheck records missing entries or invalid registration even after a zero exit", async () => {
    const args = [...await document(cask()), "--action", "install"];
    const { confirmation } = cli(args);
    expect(confirmation).toBeTruthy();
    await fs.writeFile(path.join(home, "next"), "");
    expect(cli([...args, "--confirm", confirmation], 1)).toMatchObject({ status: "failed", after: { owner: { state: "absent" } } });
    await fs.writeFile(path.join(home, "next"), "ego-lite " + disk);
    const after = cli([...args, "--confirm", confirmation], 3);
    expect(after.after.app.identity).toBe("missing");
    expect(after.after.cli[0].status).toBe("guidance");
    expect(after.status).toBe("partial");
    expect(await writes()).toEqual(["install --cask ego-lite", "install --cask ego-lite"]);
  });

  test("blocks writes when a declared private adaptation has no independent source evidence", async () => {
    const cfg = cask();
    cfg.skills.push({ sourceId: "local", leafId: "local:private", private: true,
      name: "private", roots: [client], entry: "codex" });
    const review = await document(cfg);
    expect(cli([...review, "--action", "install"], 4)).toMatchObject({
      confirmation: null, reason: "private-skill-not-independent",
    });
    expect(await writes()).toEqual([]);
  });

  async function updateFixture(mode: string) {
    await fs.symlink(await bundle(), path.join(client, "ego-browser"));
    await fs.writeFile(path.join(home, "receipt"), "ego-lite " + disk);
    await fs.writeFile(path.join(home, "outdated"), mode);
    return [...await document(cask()), "--action", "update"];
  }

  macBundleTest.each(["empty", "other", "extra", "blank", "padded", "error", "wrong-code", "signal", "timeout"])(
    "Brew outdated stays unverified on %s", async mode => {
      const result = cli(await updateFixture(mode), 4, 20000);
      expect(result).toMatchObject({ reason: "update-unverified", confirmation: null });
      expect(result.before.owner.outdated).toBeUndefined();
      expect(await writes()).toEqual([]);
      await unexecuted();
    }, 25000,
  );

  macBundleTest("Brew outdated exit 1 does not excuse a write returning the same name and exit 1", async () => {
    const args = await updateFixture("yes");
    await fs.writeFile(path.join(home, "write-error"), "fail");
    const preview = cli(args);
    expect(preview.before.owner.outdated).toBe(true);
    const result = cli([...args, "--confirm", preview.confirmation], 1);
    expect(result).toMatchObject({ result: "command-failed", status: "failed", after: { owner: { outdated: true } } });
    expect(await writes()).toEqual(["upgrade --cask ego-lite"]);
  });

  macBundleTest("Brew outdated rechecks before writing and rejects a changed plan", async () => {
    const args = await updateFixture("zero");
    const preview = cli(args);
    expect(preview.before.owner.outdated).toBe(true);
    await fs.writeFile(path.join(home, "outdated"), "error");
    const stopped = cli([...args, "--confirm", preview.confirmation], 4);
    expect(stopped.reason).toBe("update-unverified");
    expect(await writes()).toEqual([]);
  });

  macBundleTest("reviewed update requires an outdated receipt and never invokes the helper", async () => {
    const launch = await bundle();
    await fs.symlink(launch, path.join(client, "ego-browser"));
    await fs.writeFile(path.join(home, "receipt"), "ego-lite " + disk);
    await fs.writeFile(path.join(home, "next"), "ego-lite " + disk);
    const args = [...await document(cask()), "--action", "update"];
    expect(cli(args).reason).toBe("already-current");
    await fs.writeFile(path.join(home, "outdated"), "yes");
    const plan = cli(args);
    expect(plan.confirmation).toBeTruthy();
    const result = cli([...args, "--confirm", plan.confirmation], 3);
    expect(result.after.owner.outdated).toBe(true);
    expect(result.status).toBe("partial");
    expect(await writes()).toEqual(["upgrade --cask ego-lite"]);
    await unexecuted();
  });
});
