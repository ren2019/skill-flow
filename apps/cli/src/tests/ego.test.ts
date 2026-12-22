import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { useSkillFlowSandbox } from "./test-helpers.js";

describe.sequential("Ego Lite offline component maintenance", () => {
  const sandbox = useSkillFlowSandbox();
  let home: string, app: string, bin: string, target: string, other: string;

  const plist = '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.fixture</string><key>CFBundleShortVersionString</key><string>2.0</string></dict></plist>';
  const main = "fixture application";
  const bundled = '#!/bin/sh\n/bin/echo ran > "$HOME/unexpected"\nexit 91';
  const manifest = (version: string) => JSON.stringify({ name: "ego-browser", bin: { "ego-browser": "ego-browser" }, version });
  const standalone = '#!/bin/sh\n[ "$*" = upgrade ] || exit 92\necho \'' + manifest("2") + '\' > "$HOME/.local/bin/package.json"';
  const failing = "#!/bin/sh\nexit 23";
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  // Only this in-process command registration has synthetic pins. Never read
  // expected digests from the files under test or introduce CLI trust flags.
  const pins = [{ plistSha256: hash(plist), executable: "fixture", executableSha256: hash(main),
    bundledCliSha256: hash(bundled), standaloneCliSha256: [hash(standalone), hash(failing)] }];
  const fixtureCommand = `
    import { Command } from "commander";
    import { registerEgo } from "./src/commands/ego.ts";
    const external = new Command();
    registerEgo(external, ${JSON.stringify(pins)});
    await external.parseAsync(process.argv.slice(1), { from: "user" });
  `;

  beforeEach(async () => {
    home = await fs.realpath(sandbox.sandboxRoot);
    app = path.join(home, "ego lite.app");
    bin = path.join(home, ".local/bin");
    target = path.join(home, "codex");
    other = path.join(home, "claude");
    await fs.mkdir(path.join(app, "Contents/MacOS"), { recursive: true });
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(app, "Contents/Info.plist"), plist);
    await fs.writeFile(path.join(app, "Contents/MacOS/fixture"), main, { mode: 0o755 });
  });

  function invoke(args: string[], status = 0, trustedFixture = false) {
    const entry = trustedFixture ? ["--input-type=module", "--eval", fixtureCommand, "--"] : ["src/cli.tsx", "external"];
    const r = spawnSync(process.execPath, ["--import", "tsx", ...entry, "ego",
      "--app", app, "--agent", "codex", "--bin-dir", bin, "--json", ...args], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      env: { HOME: home, PATH: bin, SKILL_FLOW_TARGET_CODEX: target, SKILL_FLOW_TARGET_CLAUDE_CODE: other,
        SKILL_FLOW_STATE_ROOT: sandbox.stateRoot }, encoding: "utf8", timeout: 9000,
    });
    expect(r.status, r.stderr + r.stdout).toBe(status);
    return JSON.parse(r.stdout).data;
  }

  async function skill(version: string) {
    const dir = path.join(home, version, "ego-browser");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "SKILL.md"), "---\nname: ego-browser\ndescription: fixture\nversion: " + version + "\n---\n");
    return dir;
  }

  test.each(["foreign", "unknown", "missing"])("rejects %s App identity before authorizing any operation", async kind => {
    if (kind === "foreign") {
      const renamed = path.join(home, "Visual Studio Code.app");
      await fs.rename(app, renamed);
      app = renamed;
      await fs.writeFile(path.join(app, "Contents/Info.plist"),
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.microsoft.VSCode</string><key>CFBundleShortVersionString</key><string>8.7.6.5</string></dict></plist>');
    }
    const launcher = path.join(app, "Contents/MacOS/ego-browser");
    await fs.writeFile(launcher, '#!/bin/sh\n/bin/echo ran > "$HOME/unexpected"', { mode: 0o755 });
    if (kind === "missing") await fs.rm(app, { recursive: true });
    const status = invoke(["--bin-dir", path.dirname(launcher)]).before;
    expect(status.app.version).toBeNull();
    expect(status.app.guide).toBeNull();
    expect(status.cli.bundled).toBe(false);
    expect(status.cli.version).toBeNull();
    expect(status.cli.versionBasis).toBe("unverified");
    const source = await skill("1");
    for (const action of ["repair-path", "upgrade-app", "upgrade-cli", "distribute", "update-skill"]) {
      expect(invoke(["--action", action, "--source", source,
        ...(action === "repair-path" ? ["--bundled-cli", launcher] : [])], 1)).toBeNull();
    }
    await expect(fs.lstat(path.join(bin, "ego-browser"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(home, "unexpected"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("does not run an unknown standalone launcher even with matching package metadata", async () => {
    await fs.writeFile(path.join(bin, "ego-browser"), '#!/bin/sh\n/bin/echo ran > "$HOME/unexpected"', { mode: 0o755 });
    await fs.writeFile(path.join(bin, "package.json"), JSON.stringify({name: "ego-browser", bin: "ego-browser", version: "9"}));
    expect(invoke([]).before.cli.version).toBeNull();
    invoke(["--action", "upgrade-cli"], 1);
    await expect(fs.stat(path.join(home, "unexpected"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  const run = (args: string[], status = 0) => invoke(args, status, true);

  test("even a matching fixture is not implicitly trusted by the shipped CLI", async () => {
    const file = path.join(bin, "ego-browser");
    await fs.writeFile(file, standalone, { mode: 0o755 });
    expect(invoke([]).before.app.identity).toBe("unverified");
    const args = ["--action", "upgrade-cli"];
    const preview = run(args);
    expect(preview.confirmation).toBeTruthy();
    invoke([...args, "--confirm", preview.confirmation], 1);
    await expect(fs.stat(path.join(bin, "package.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rejects a replaced launcher, copied plist or foreign bundle even with known pins", async () => {
    const launcher = path.join(app, "Contents/MacOS/ego-browser");
    await fs.writeFile(launcher, "#!/bin/sh\nexit 99", { mode: 0o755 });
    const args = ["--action", "repair-path", "--bundled-cli", launcher];
    run(args, 1);
    const check = run(["--bin-dir", path.dirname(launcher)]).before;
    expect(check.app.identity).toBe("verified");
    expect(check.cli).toMatchObject({ verified: false, bundled: false, version: null });
    await fs.writeFile(launcher, bundled);
    const digest = run(args).confirmation;
    expect(digest).toBeTruthy();
    await fs.writeFile(path.join(app, "Contents/MacOS/fixture"), "foreign");
    run([...args, "--confirm", digest], 1);
    expect(run([]).before.app.version).toBeNull();
    await fs.writeFile(path.join(app, "Contents/MacOS/fixture"), main);
    await fs.writeFile(path.join(app, "Contents/Info.plist"), plist.replace("test.fixture", "com.microsoft.VSCode"));
    run(args, 1);
    await expect(fs.lstat(path.join(bin, "ego-browser"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.runIf(process.platform === "darwin")("guides App upgrades and repairs a missing launcher without installing another copy", async () => {
    const launcher = path.join(app, "Contents/MacOS/ego-browser");
    await fs.writeFile(launcher, bundled, { mode: 0o755 });
    const args = ["--action", "repair-path", "--bundled-cli", launcher];
    const preview = run(args);
    expect(preview.before.app.version).toBe("2.0");
    expect(preview.before.cli.selected).toBeNull();
    expect(run([...args, "--confirm", preview.confirmation]).after.cli).toMatchObject({ bundled: true, verified: true, version: null, versionBasis: "unverified" });
    expect(run(["--action", "upgrade-cli"]).confirmation).toBeNull();
    expect(run(["--action", "upgrade-app"]).before.app.guide).toContain("install.md");
    await expect(fs.stat(path.join(home, "unexpected"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("detects PATH conflict, runs only fixed upgrade and rechecks version", async () => {
    const file = path.join(bin, "ego-browser");
    await fs.writeFile(path.join(bin, "package.json"), manifest("1"));
    await fs.writeFile(file, standalone, { mode: 0o755 });
    const second = path.join(home, "old");
    await fs.mkdir(second);
    await fs.writeFile(path.join(second, "ego-browser"), "#!/bin/sh\nexit 93", { mode: 0o755 });
    expect(run(["--bin-dir", second]).before.cli.conflict).toBe(true);
    const args = ["--action", "upgrade-cli"];
    run([...args, "--bin-dir", second], 1);
    const preview = run(args);
    expect(preview.before.cli.selected.realPath).toBe(file);
    expect(preview.before.cli.version).toBe("1");
    expect(run([...args, "--confirm", preview.confirmation]).after.cli.version).toBe("2");
    await fs.writeFile(file, failing);
    run([...args, "--confirm", preview.confirmation], 1);
    const failed = run(args);
    expect(failed.before.cli.selected.realPath).toBe(file);
    run([...args, "--confirm", failed.confirmation], 1);
  });

  test("distributes to one Agent only, prevents duplicates, retargets an approved link and refuses drift", async () => {
    await fs.writeFile(path.join(bin, "ego-browser"), standalone, { mode: 0o755 });
    const first = await skill("1");
    const next = await skill("2");
    const args = ["--action", "distribute", "--source", first];
    const preview = run(args);
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    const report = run([...args, "--confirm", preview.confirmation]).after;
    expect(report.skill.linked).toBe(first);
    expect(report.skill.installed.version).toBe("1");
    expect(run(args).confirmation).toBeNull();
    await expect(fs.stat(other)).rejects.toMatchObject({ code: "ENOENT" });
    const update = ["--action", "update-skill", "--source", next, "--previous", first];
    const plan = run(update);
    expect(run([...update, "--confirm", plan.confirmation]).after.skill.installed.version).toBe("2");
    run([...update, "--confirm", plan.confirmation], 1);
    expect(await fs.readFile(path.join(first, "SKILL.md"), "utf8")).toContain("version: 1");
    expect(run([]).before.invocation).toBe("unverified");
  });

  test("does not overwrite an independent installation", async () => {
    await fs.writeFile(path.join(bin, "ego-browser"), standalone, { mode: 0o755 });
    const source = await skill("2");
    await fs.mkdir(path.join(target, "ego-browser"), { recursive: true });
    run(["--action", "distribute", "--source", source], 1);
    expect(await fs.readdir(path.join(target, "ego-browser"))).toEqual([]);
  });
});
