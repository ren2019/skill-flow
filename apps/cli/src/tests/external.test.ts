import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { useSkillFlowSandbox } from "./test-helpers.js";

describe.sequential("external program and Skill recipes", () => {
  const sandbox = useSkillFlowSandbox();
  let home: string, bin: string, root: string, log: string;
  beforeEach(async () => {
    home = await fs.realpath(sandbox.sandboxRoot);
    bin = path.join(home, ".local/bin");
    root = path.join(home, "client skills");
    log = path.join(home, "calls");
    await fs.mkdir(bin, { recursive: true });
    await fs.mkdir(root);
  });

  async function fake(tool: string, body = 'echo \'{"ok":true}\'') {
    const file = path.join(bin, tool);
    await fs.writeFile(file, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$0" "$@" > "$HOME/calls"\n' + body + "\n", { mode: 0o755 });
    return file;
  }

  function cli(args: string[], status = 0) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.tsx", "external", ...args, "--json"], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      env: { HOME: home, SKILL_FLOW_STATE_ROOT: sandbox.stateRoot, PATH: root },
      encoding: "utf8", timeout: 8000,
    });
    expect(result.status, result.stderr + result.stdout).toBe(status);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.ok).toBe(status === 0 || status === 3);
    return envelope.data;
  }

  const cases: [string, string, string, string[], string[]][] = [
    ["agent-reach", "program", "uv", [], ["tool", "install", "https://github.com/Panniantong/Agent-Reach/releases/latest/download/agent-reach.zip"]],
    ["agent-reach", "skills", "agent-reach", [], ["setup"]],
    ["lark", "program", "npx", [], ["--yes", "@larksuite/cli@latest", "install"]],
    ["lark", "skills", "skills", [], ["add", "larksuite/cli", "-y", "-g"]],
    ["playwright", "program", "npm", [], ["install", "-g", "@playwright/cli@latest"]],
    ["playwright", "skills", "playwright-cli", [], ["install", "--skills", "--global"]],
    ["playwright", "skills", "playwright-cli", ["--project"], ["install", "--skills"]],
    ["gws", "program", "npm", [], ["install", "-g", "@googleworkspace/cli"]],
    ["gws", "skills", "skills", ["--skill", "gws-drive", "--skill", "gws-gmail"],
      ["add", "https://github.com/googleworkspace/cli", "--skill", "gws-drive", "gws-gmail", "-y", "-g"]],
  ];

  test.each(cases)("previews and delegates %s %s via %s (%j)", async (provider, part, tool, extras, argv) => {
    const file = await fake(tool);
    const project = extras.includes("--project");
    const scope = project ? "project" : "global";
    const args = ["install", provider, "--part", part, "--scope", scope, ...extras, ...(project ? [root] : [])];
    const plan = cli(args);
    // Never confirm a plan resolving to a real tool, even if the fixture setup regresses.
    expect(plan).toMatchObject({ executable: file, args: argv, scope, result: "preview", cwd: project ? root : home });
    await expect(fs.stat(log)).rejects.toMatchObject({ code: "ENOENT" });
    expect(cli([...args, "--confirm", plan.confirmation])).toMatchObject({ result: "command-completed", activation: "unverified" });
    expect((await fs.readFile(log, "utf8")).trim().split("\n")).toEqual([plan.cwd, file, ...argv]);
    await expect(fs.stat(sandbox.stateRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a package document or retained adoption blocks both fixed recipes", async () => {
    const doc = path.join(home, ".config/skill-flow/packages/agent-reach.json");
    const record = path.join(home, ".local/state/skill-flow/git-packages/agent-reach/installed.json");
    for (const file of [doc, record]) {
      await fs.mkdir(path.dirname(file), {recursive:true});
      await fs.writeFile(file, "{}");
      for (const part of ["program", "skills"]) {
        cli(["install", "agent-reach", "--scope", "global", "--part", part], 2);
      }
      await fs.unlink(file);
    }
  });

  test("rejects arbitrary selections, PATH shadowing, unsupported scope and changed programs", async () => {
    const file = await fake("skills");
    await fs.writeFile(path.join(root, "skills"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    const args = ["install", "gws", "--scope", "global", "--part", "skills"];
    cli(args, 2);
    cli([...args, "--skill", "gws-drive;echo bad"], 2);
    cli(["install", "constructor", "--scope", "global", "--part", "skills"], 2);
    cli(["install", "lark", "--scope", "project", "--project", root, "--part", "skills"], 2);
    const preview = cli([...args, "--skill", "gws-drive"]);
    expect(preview.executable).toBe(file);
    cli([...args, "--skill", "gws-gmail", "--confirm", preview.confirmation], 4);
    await fs.appendFile(file, "# replaced\n");
    cli([...args, "--skill", "gws-drive", "--confirm", preview.confirmation], 4);
    await expect(fs.stat(log)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each(["exit 19", "echo broken", 'echo \'{"ok":false}\''])("rejects external setup failure %s", async body => {
    const file = await fake("agent-reach", body);
    const args = ["install", "agent-reach", "--scope", "global", "--part", "skills"];
    const preview = cli(args);
    expect(preview.executable).toBe(file);
    cli([...args, "--confirm", preview.confirmation], 1);
    await expect(fs.stat(sandbox.stateRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  async function deploy(dir: string, name: string, version = "") {
    const file = path.join(dir, name, "SKILL.md");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "---\nname: " + name + "\ndescription: fixture\n" +
      (version ? 'metadata:\n  version: "' + version + '"\n' : "") + "---\n");
    return file;
  }

  const digest = async (file: string) => createHash("sha256").update(await fs.readFile(file)).digest("hex");
  const check = (id = "agent-reach") => ["check", id, "--entry", "editor", "--bin-dir", bin, "--skill-root", root];

  async function observe(version: string, skillVersion: string) {
    const executable = await fake("agent-reach", "exit 91");
    const file = await deploy(root, "agent-reach", skillVersion);
    const sha256 = await digest(file);
    const row = { file, sha256, invocation: "success", bundledSha256: sha256, requiredCommandsPresent: true };
    const evidence = { provider: "agent-reach", entry: "editor", observedAt: new Date().toISOString(),
      executable, cliSha256: await digest(executable), cliVersion: version, upstream: "up-to-date", skills: { "agent-reach": row } };
    const evidenceFile = path.join(home, "record.json");
    return { row, evidence, save: () => fs.writeFile(evidenceFile, JSON.stringify(evidence)), args: [...check(), "--evidence", evidenceFile] };
  }

  test.each([["2.0.0", "1.0.0"], ["1.0.0", "2.0.0"]])("compares CLI %s with Skill %s independently of compatibility", async (a, b) => {
    const { row, save, args } = await observe(a, b);
    await save();
    const data = cli(args, 3);
    expect(data.installation.version).toBe(a);
    expect(data.skills[0]).toMatchObject({ comparison: "different", compatibility: "compatible",
      deployment: { selected: { version: b } }, effective: { invocation: "success" } });
    row.bundledSha256 = "not-the-distributed-copy";
    await save();
    expect(cli(args, 3).skills[0].compatibility).toBe("unverified");
    row.requiredCommandsPresent = false;
    await save();
    expect(cli(args, 4).skills[0].compatibility).toBe("incompatible");
    await expect(fs.stat(log)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("keeps invocation evidence local to entry, time and both fingerprints, never executes a probe", async () => {
    const { row, evidence, save, args } = await observe("1", "1");
    await save();
    expect(cli(args).status).toBe("HEALTHY");
    expect(cli(check(), 3).skills[0].effective.invocation).toBe("unverified");
    row.invocation = "failed";
    await save();
    expect(cli(args, 4).skills[0].effective.invocation).toBe("failed");
    evidence.entry = "terminal";
    await save();
    expect(cli(args, 3).observation.problem).toBe("wrong-entry");
    evidence.entry = "editor";
    evidence.observedAt = "2020-01-01T00:00:00Z";
    await save();
    expect(cli(args, 3).observation.problem).toBe("stale");
    evidence.observedAt = new Date().toISOString();
    await save();
    await fs.appendFile(row.file, "edited");
    expect(cli(args, 3).skills[0].effective.reason).toBe("skill-changed");
    await fs.appendFile(evidence.executable, "# changed");
    expect(cli(args, 3).observation.problem).toBe("program-changed");
    await expect(fs.stat(log)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(sandbox.stateRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("reports partial installations, shared links, shadowed paths and missing versions", async () => {
    const binary = await fake("agent-reach");
    expect(cli(check(), 4).skills[0].effective.reason).toBe("missing-skill");
    await fs.unlink(binary);
    const file = await deploy(root, "agent-reach");
    expect(cli(check(), 4).installation.selected).toBeNull();
    await fake("agent-reach");
    const extra = path.join(home, "extra");
    await deploy(extra, "agent-reach", "2.0.0");
    const alias = path.join(home, "alias");
    await fs.symlink(root, alias);
    const data = cli([...check(), "--skill-root", alias, "--skill-root", extra], 3);
    expect(data.skills[0].deployment).toMatchObject({ selected: { realPath: file, version: null },
      aliases: [{ realPath: file }], shadowed: [{ version: "2.0.0" }] });
    expect(data.skills[0].comparison).toBe("unverified");
  });

  test("reads uv metadata without executing a launcher and detects a changed package", async () => {
    const { save, args } = await observe("1.0.0", "1.0.0");
    await save();
    const dir = path.join(bin, "../lib/python3.12/site-packages/agent_reach-2.0.0.dist-info");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "METADATA"), "Name: agent-reach\nVersion: 2.0.0\n");
    const older = path.join(home, "older");
    await fs.mkdir(older);
    await fs.writeFile(path.join(older, "agent-reach"), "#!/bin/sh\nexit 91", { mode: 0o755 });
    const result = cli([...args, "--bin-dir", older], 3);
    expect(result.installation).toMatchObject({ version: "2.0.0", versionSource: "dist-info" });
    expect(result.installation.shadowed).toHaveLength(1);
    expect(result.skills[0]).toMatchObject({ comparison: "different", effective: { invocation: "unverified" } });
    expect(result.observation.problem).toBe("package-version-changed");
    await expect(fs.stat(log)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([["lark", "lark-cli", ["lark-shared"]], ["playwright", "playwright-cli", ["playwright-cli"]],
    ["gws", "gws", ["gws-gmail", "gws-drive"]]] as const)("checks %s Skill files without calling the program", async (id, command, names) => {
    await fake(command);
    for (const name of names) await deploy(root, name);
    const data = cli([...check(id), ...names.flatMap(name => ["--skill", name])], 3);
    expect(data.skills.map((item: { name: string }) => item.name)).toEqual(names);
    await expect(fs.stat(log)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
