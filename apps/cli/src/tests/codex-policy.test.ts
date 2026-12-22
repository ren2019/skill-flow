import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { SkillFlowApp } from "@skill-flow/query/runtime";
import { StateStore } from "@skill-flow/storage/state-store";
import { createRepo, git, skillDoc, useSkillFlowSandbox } from "./test-helpers.js";
import { policyDocument } from "@skill-flow/query/codex-yaml";

describe.sequential("Codex policy on isolated managed copies", () => {
  const sandbox = useSkillFlowSandbox();

  async function setup(yaml?: string, name = "honcho-recall") {
    const source = await createRepo(sandbox.sandboxRoot, {
      [name + "/SKILL.md"]: skillDoc(name, "Synthetic example. No real service."),
      [name + "/scripts/task.py"]: "raise RuntimeError('never execute')",
      ...(yaml ? { [name + "/agents/openai.yaml"]: yaml } : {}),
    });
    const app = new SkillFlowApp();
    expect((await app.addSource(source, { sourceIdOverride: "demo", project: false })).ok).toBe(true);
    const store = new StateStore(sandbox.stateRoot);
    const state = await store.readState();
    await store.writeState({ ...state, preferences: { ...state.preferences,
      targetStrategyOverrides: { codex: { strategy: "copy", reason: "user", updatedAt: new Date().toISOString() } } } });
    const leaf = state.lockFile.leafInventory.find(item => item.sourceId === "demo")!;
    expect((await app.applyDraft("demo", { selectedLeafIds: [leaf.id], enabledTargets: ["codex"] })).ok).toBe(true);
    const target = (await store.readState()).lockFile.projections.find(p => p.leafId === leaf.id && p.target === "codex")!;
    expect(target.strategy).toBe("copy");
    const file = path.join(target.targetPath, "agents/openai.yaml");
    const upstream = path.join(leaf.absolutePath, "agents/openai.yaml");
    function cli(args: string[], status = 0, harness = "codex") {
      const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.tsx", "policy", leaf.id,
        "--harness", harness, "--json", ...args], {
        env: process.env, cwd: path.resolve(import.meta.dirname, "../.."), encoding: "utf8", timeout: 8000,
      });
      expect(r.status, r.stdout + r.stderr).toBe(status);
      return JSON.parse(r.stdout);
    }
    function apply(mode: string) {
      const args = ["--mode", mode];
      const { data } = cli(args);
      expect(data.confirmation).toBeTruthy();
      return cli([...args, "--confirm", data.confirmation]).data;
    }
    function update(args: string[], status = 0) {
      const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.tsx", "update", "demo", "--json", ...args],
        { env: process.env, cwd: path.resolve(import.meta.dirname, "../.."), encoding: "utf8", timeout: 10000 });
      expect(r.status, r.stdout + r.stderr).toBe(status);
      return JSON.parse(r.stdout);
    }
    return { target: target.targetPath, file, upstream, cli, apply, update, source };
  }

  test("creates minimal YAML, replays on fresh copies, then follows the current upstream", async () => {
    const { file, upstream, cli, apply } = await setup();
    expect(cli([]).data.disk).toBeNull();
    await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    const result = apply("manual");
    expect(result).toMatchObject({ intent: "manual", written: true, disk: false, invocation: "unverified", recognition: "unverified" });
    expect(await fs.readFile(file, "utf8")).toBe("policy:\n  allow_implicit_invocation: false\n");
    const inode = (await fs.stat(file)).ino;
    expect(cli(["--mode", "manual"]).data.confirmation).toBeNull();
    expect((await fs.stat(file)).ino).toBe(inode);
    await fs.unlink(file);
    expect(apply("manual").disk).toBe(false);
    await fs.mkdir(path.dirname(upstream), { recursive: true });
    await fs.writeFile(upstream, "policy:\n  allow_implicit_invocation: true\n");
    expect(cli(["--mode", "manual"], 4).data.conflict).toBe("upstream-field");
    expect(apply("follow").disk).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe(await fs.readFile(upstream, "utf8"));
  });

  test("preserves other YAML, distinguishes mixed drift and blocks edited fields", async () => {
    const base = "interface:\r\n  display_name: Sample\r\npolicy:\r\n  other: yes\r\n";
    const { file, upstream, cli, apply } = await setup(base);
    apply("auto");
    const active = await fs.readFile(file, "utf8");
    expect(active).toBe(base.replace("  other:", "  allow_implicit_invocation: true\r\n  other:"));
    await fs.writeFile(file, active.replace("Sample", "Local"));
    expect(cli([]).data).toMatchObject({ activeOverride: true, drift: { otherFields: true } });
    const preview = cli(["--mode", "manual"]).data;
    await fs.writeFile(file, active.replace("true", "false"));
    expect(cli(["--mode", "manual", "--confirm", preview.confirmation], 4).data.conflict).toBe("edited-field");
    await fs.writeFile(file, active.replace("Sample", "Local"));
    apply("follow");
    expect(await fs.readFile(file, "utf8")).toBe(base.replace("Sample", "Local"));
    expect(await fs.readFile(upstream, "utf8")).toBe(base);
  });

  test("preserves a local adaptation through an unrelated metadata upgrade and detects stale previews", async () => {
    const { file, upstream, cli, apply } = await setup("interface:\n  display_name: Before\n");
    const before = cli(["--mode", "manual"]).data;
    expect(before.clientSupport).toBe("unknown");
    expect(before.verify.expected).toBe("manual-only");
    const update = "interface:\n  display_name: After\n";
    await fs.writeFile(upstream, update);
    await fs.writeFile(file, update);
    cli(["--mode", "manual", "--confirm", before.confirmation], 4);
    expect(apply("manual").disk).toBe(false);
    await fs.writeFile(upstream, update + "# new upstream metadata\n");
    await fs.copyFile(upstream, file);
    expect(apply("manual").disk).toBe(false);
    expect(await fs.readFile(file, "utf8")).toContain("# new upstream metadata");
    expect(apply("follow").disk).toBeNull();
    expect(await fs.readFile(file, "utf8")).toBe(await fs.readFile(upstream, "utf8"));
  });

  test("optional UI overrides are quoted, reviewed, reversible and preserve other edits", async () => {
    const base = "interface:\n  display_name: Original # keep\n  icon_small: ./icon.svg\n";
    const { file, upstream, cli, apply } = await setup(base);
    const args = ["--mode", "manual", "--display-name", "Recall", "--short-description", "Test: only",
      "--default-prompt", "Find #1"];
    const plan = cli(args).data;
    expect(plan.interface.after).toEqual({ display_name: "Recall", short_description: "Test: only", default_prompt: "Find #1" });
    expect(await fs.readFile(file, "utf8")).toBe(base);
    cli([...args, "--confirm", plan.confirmation]);
    const changed = await fs.readFile(file, "utf8");
    expect(changed).toContain('display_name: "Recall" # keep');
    expect(changed).toContain('short_description: "Test: only"');
    expect(changed).toContain('default_prompt: "Find #1"');
    expect(cli(args).data.writes).toBe(false);
    await fs.writeFile(file, changed.replace("icon.svg", "new.svg"));
    apply("follow");
    expect(await fs.readFile(file, "utf8")).toBe(base.replace("icon.svg", "new.svg"));
    expect(await fs.readFile(upstream, "utf8")).toBe(base);
  });

  test("normal managed update previews, requires confirmation and replays only approved fields", async () => {
    const { file, source, upstream, cli, update } = await setup();
    const args = ["--mode", "manual", "--display-name", "Recall"];
    cli([...args, "--confirm", cli(args).data.confirmation]);
    const vendor = path.join(source, "honcho-recall/agents/openai.yaml");
    await fs.mkdir(path.dirname(vendor), { recursive: true });
    const publish = async (body: string) => {
      await fs.writeFile(vendor, body);
      git(source, ["add", "."]);
      git(source, ["commit", "-m", "fixture"]);
    };
    const metadata = "interface:\n  icon_small: ./v2.svg\n";
    await publish(metadata);
    const digest = update(["--dry-run"]).data.check.codexReplay.confirmation;
    expect(update([], 1).errors[0].code).toBe("CODEX_REPLAY_CONFIRMATION_REQUIRED");
    await expect(fs.stat(upstream)).rejects.toMatchObject({ code: "ENOENT" });
    await publish(metadata.replace("v2", "v3"));
    expect(update(["--confirm-policies", digest], 1).errors[0].code).toBe("CODEX_REPLAY_CONFIRMATION_REQUIRED");
    const preview = update(["--dry-run"]).data.check.codexReplay;
    expect(preview.items[0].fields).toContain("interface.display_name");
    update(["--confirm-policies", preview.confirmation]);
    expect(await fs.readFile(upstream, "utf8")).toBe(metadata.replace("v2", "v3"));
    const deployed = await fs.readFile(file, "utf8");
    expect(deployed).toContain("allow_implicit_invocation: false");
    expect(deployed).toContain('display_name: "Recall"');
    expect(deployed).toContain("./v3.svg");
    expect(cli([]).data.activeOverride).toBe(true);
    const noChange = update(["--dry-run"]).data.check;
    expect(noChange.items[0].localChanges).toEqual([]);
    expect(noChange.status).toBe("up-to-date");
    await fs.appendFile(file, "# unexpected edit\n");
    expect(update(["--dry-run"], 1).errors[0].message).toContain("unreviewed local drift");
    await fs.writeFile(file, deployed);
    await publish("interface:\n  display_name: conflicting\n");
    expect(update(["--dry-run"], 1).errors[0].message).toContain("upstream conflict");
    expect(update(["--confirm-policies", preview.confirmation], 1).errors[0].code).toBe("CODEX_REPLAY_BLOCKED");
    expect(await fs.readFile(file, "utf8")).toBe(deployed);
    expect(await fs.readFile(upstream, "utf8")).toBe(metadata.replace("v2", "v3"));
  });

  test("stops on deep pstack changes, detects unsupported harnesses and redirects", async () => {
    const { cli, target } = await setup(undefined, "pstack");
    expect(cli([], 4, "claude-code").data.capability).toBe("unsupported");
    expect(cli([], 4, "new-client").data.capability).toBe("unknown");
    expect(cli(["--client-support", "unsupported"], 4).data.capability).toBe("unsupported");
    await fs.appendFile(path.join(target, "scripts/task.py"), "\n# role routing change");
    expect(cli(["--mode", "manual"], 4).data.conflict).toBe("deep-change");
    await fs.symlink(sandbox.sandboxRoot, path.join(target, "agents"));
    expect(cli(["--mode", "auto"], 4).ok).toBe(false);
    await expect(fs.stat(path.join(sandbox.sandboxRoot, "openai.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("undo removes generated YAML and never edits SKILL.md, scripts or original files", async () => {
    const { apply, file, upstream, target } = await setup();
    const original = await fs.readFile(path.join(target, "SKILL.md"));
    apply("auto");
    apply("follow");
    for (const p of [file, upstream]) await expect(fs.stat(p)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(target, "SKILL.md"))).toEqual(original);
    expect(await fs.readFile(path.join(target, "scripts/task.py"), "utf8")).toBe("raise RuntimeError('never execute')");
  });
});

test("preserves comments, rejects ambiguous YAML", () => {
  expect(policyDocument("policy:\n  allow_implicit_invocation: true # note\n").render(false))
    .toBe("policy:\n  allow_implicit_invocation: false # note\n");
  for (const bad of ["policy: {}", "policy:\npolicy:", "policy:\n  allow_implicit_invocation: maybe",
    "policy:\n  allow_implicit_invocation: true\n  allow_implicit_invocation: false"]) {
    expect(() => policyDocument(bad)).toThrow();
  }
});
