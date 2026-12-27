import { SkillFlowApp } from "@skill-flow/query/runtime";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, test, describe } from "vitest";
import { StateStore } from "@skill-flow/storage/state-store";
import { dependencies, removalConflict, closure } from "@skill-flow/storage/skill-dependencies";
import { instancePath, relationships } from "../dependencies.js";
import { useSkillFlowSandbox } from "./test-helpers.js";

describe("skill dependencies", () => {
  const box = useSkillFlowSandbox();
  test("deduplicates aliases, preserves owners, blocks deletion and cycles", async () => {
    const store = new StateStore(box.stateRoot);
    const state = await store.readState();
    const ids = ["agent-reach", "ego-browser-use", "remio"];
    state.lockFile.leafInventory = ids.map(id => ({
      id, sourceId: id, valid: true, title: id, linkName: id, description: "", contentHash: "",
      absolutePath: box.sandboxRoot, relativePath: ".", skillFilePath: "SKILL.md",
    }));
    await store.writeState(state);
    const graph = () => dependencies(box.stateRoot);
    const run = (action:string, skill:string, fields = {}) =>
      store.withMutationLock(() => relationships(store, { action, skill, ...fields }));
    const program = path.join(await fs.realpath(box.sandboxRoot), "ffmpeg");
    await fs.writeFile(program, "#!/bin/sh\nexit 9", { mode: 0o700 });
    await fs.symlink(program, program + "-alias");
    expect(await graph()).toMatchObject({ programs: [], links: [] });
    await run("add","agent-reach",{program, role:"primary"});
    await run("add","remio",{program: program+"-alias"});
    expect((await graph()).programs).toHaveLength(1);
    await run("link","agent-reach",{target:"ego-browser-use"});
    await run("link","ego-browser-use",{target:"remio"});
    expect([...closure(await graph(), ["agent-reach"])]).toEqual(ids);
    await expect(run("link","remio",{target:"agent-reach"})).rejects.toThrow(/cycle/);
    await expect(run("unlink","agent-reach",{program})).rejects.toThrow(/Transfer/);
    expect(await removalConflict(box.stateRoot, ["remio"])).toBeTruthy();
    expect(await new SkillFlowApp().uninstall(["remio"])).toMatchObject({
      ok: false, errors: [{code: "SKILL_DEPENDENCIES_IN_USE"}],
    });
    await run("transfer","agent-reach",{program,target:"remio"});
    await run("unlink","agent-reach",{program});
    expect((await graph()).programs[0]?.owner).toBe("remio");
    await run("unlink","remio",{program});
    expect((await graph()).programs).toHaveLength(0);
    expect((await fs.stat(program)).isFile()).toBe(true);
  });
  test("Windows drive paths and UNC aliases", () => {
    expect(instancePath("C:/Tools/../NPM/Foo")).toBe("c:\\npm\\foo");
    expect(instancePath("//Server/share/Tool".replaceAll("/", "\\"))).toBe("\\\\server\\share\\tool");
  });
});
