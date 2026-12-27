import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, test, describe, vi } from "vitest";
import { StateStore } from "@skill-flow/storage/state-store";
import { dependencyRequest, withDependencyChecks } from "../dependency-service.js";
import { desktopSkills } from "../desktop-skills.js";
import { globalLayout } from "../npm-dependency.js";
import { useSkillFlowSandbox } from "./test-helpers.js";

const manager = `#!/usr/bin/env node
const fs = require("fs");
const home = process.env.HOME;
const args = process.argv.slice(2);
const prefix = args.at(-1);
if(args.at(-2)!=="--prefix") process.exit(80);
fs.appendFileSync(home+"/calls",args.join(" ")+"\\n");
const dir = prefix+"/lib/node_modules/@example/opencli";
const manifest = dir+"/package.json";
const pkg = JSON.parse(fs.readFileSync(manifest));
switch(args[0]){
case "prefix": console.log(prefix); break;
case "ls": console.log(JSON.stringify({dependencies:{[pkg.name]:{...pkg,path:dir}}}));break;
case "view":
  if (fs.existsSync(home+"/swap")) fs.renameSync(home+"/swap",home+"/active");
  if (fs.existsSync(home+"/conflict")) fs.renameSync(home+"/conflict",home+"/other/opencli");
  console.log(JSON.stringify(fs.readFileSync(home+"/latest","utf8")));
  break;
case "install":
if(args[2]!=="@example/opencli@2.0.0")process.exit(89);
if(!fs.existsSync(home+"/noop"))fs.writeFileSync(manifest, JSON.stringify({...pkg,version:"2.0.0"}));break;
default: process.exit(99);
}`;

describe("npm dependencies", () => {
  const box = useSkillFlowSandbox();
  afterEach(() => vi.unstubAllEnvs());
  test("Windows global layout is not a POSIX bin or lib directory", () => {
    expect(globalLayout("C:/Users/Me/AppData/Roaming/npm","@org/tool")).toEqual({
      bin: "C:\\Users\\Me\\AppData\\Roaming\\npm",
      instance: "C:\\Users\\Me\\AppData\\Roaming\\npm\\node_modules\\@org\\tool",
    });
  });

  async function twoPrefixes() {
    const home = await fs.realpath(box.sandboxRoot);
    vi.stubEnv("HOME",home);
    const store = new StateStore(box.stateRoot);
    const state = await store.readState();
    const skill = "agent-reach";
    state.lockFile.leafInventory = [skill,"remio"].map(id => ({
      id, sourceId: id, valid: true, title: id, linkName: id, description: "", contentHash: "",
      absolutePath: home, relativePath: ".", skillFilePath: "SKILL.md",
    }));
    await store.writeState(state);
    await fs.mkdir(home+"/.local/bin",{recursive:true});
    await fs.writeFile(home+"/.local/bin/npm",manager,{mode:0o700});
    const npm = "@example/opencli", bin = "opencli";
    const first = home+"/first prefix", second = home+"/second";
    for(const prefix of [first, second]) {
      const { instance } = globalLayout(prefix,npm);
      await fs.mkdir(instance,{recursive:true});
      await fs.mkdir(prefix+"/bin");
      await fs.writeFile(instance+"/package.json",JSON.stringify({name:npm,version:"1.0.0",bin:{opencli:"cli.js"}}));
      await fs.writeFile(instance+"/cli.js","#!/bin/sh\nexit 98",{mode:0o700});
      await fs.symlink(instance+"/cli.js",prefix+"/bin/"+bin);
    }
    const add = {action:"add",skill,npm,bin,prefix:first};
    return { home, first, second, skill, npm, add };
  }

  test.each(["switch during view", "new conflict during view", "symlink followed by .."])(
    "rejects a stale upgrade without writing either prefix: %s", async change => {
      const { home, first, second, skill, npm, add } = await twoPrefixes();
      const launcher = first + "/bin/opencli";
      const alternate = second + "/bin/opencli";
      await fs.mkdir(home + "/other");
      await fs.symlink(first + "/bin", home + "/active");
      const root = change === "symlink followed by .." ? first + "/bin" : home + "/active";
      vi.stubEnv("PATH", [root, home + "/other"].join(path.delimiter));
      await fs.writeFile(home + "/latest", "2.0.0");
      const preview = await dependencyRequest(add) as { confirmation: string; document: string };
      await dependencyRequest({ ...add, confirm: preview.confirmation });
      const update = { action: "update", skill, program: preview.document };
      const { confirmation } = await dependencyRequest(update) as { confirmation: string };
      expect(confirmation).toBeTruthy();

      if (change === "switch during view") {
        await fs.symlink(second + "/bin", home + "/swap");
      } else if (change === "new conflict during view") {
        await fs.symlink(alternate, home + "/conflict");
      } else {
        await fs.mkdir(second + "/bin/nested");
        await fs.symlink(second + "/bin/nested", root + "/alias");
        vi.stubEnv("PATH", root + "/alias/.." + path.delimiter + home + "/other");
      }
      const snapshot = () => Promise.all([first, second].flatMap(prefix => [
        fs.readFile(globalLayout(prefix, npm).instance + "/package.json"),
        fs.readFile(prefix + "/bin/opencli"),
        fs.readlink(prefix + "/bin/opencli"),
      ]));
      const before = await snapshot();
      await expect(dependencyRequest({ ...update, confirm: confirmation })).rejects.toThrow(/changed/);
      expect(await fs.readFile(home + "/calls", "utf8")).not.toMatch(/^(install|update) /m);
      expect(await snapshot()).toEqual(before);
      const selected = change === "new conflict during view" ? home + "/other" : process.env.PATH!.split(path.delimiter)[0];
      expect(await fs.realpath(selected + "/opencli")).toBe(await fs.realpath(alternate));
      expect(await fs.realpath(launcher)).not.toBe(await fs.realpath(alternate));
    },
  );

  test("adopts only the selected prefix and rechecks each distinct instance once", async () => {
    const { home, first, second, skill, npm, add } = await twoPrefixes();
    const result = {ok:true, data:{items:[]}};
    expect(await withDependencyChecks(result)).toBe(result);
    vi.stubEnv("PATH",first+"/bin");
    await expect(dependencyRequest({...add,roots:[second+"/bin",first+"/bin"]})).rejects.toThrow(/prefix/);
    const preview = await dependencyRequest(add) as {confirmation:string; document:string};
    await expect(fs.stat(home+"/calls")).rejects.toThrow();
    await expect(dependencyRequest({...add,prefix:second,roots:[second+"/bin"],confirm:preview.confirmation})).rejects.toThrow(/changed/);
    await dependencyRequest({...add,confirm:preview.confirmation});
    const program = preview.document;
    await dependencyRequest({action:"link",skill:"remio",program});
    await dependencyRequest({action:"add",skill:"remio",program:first+"/bin/opencli"});
    expect(await dependencyRequest({action:"list"})).toMatchObject({programs:[{document:program,owner:skill}]});
    const other = await dependencyRequest({...add,prefix:second,roots:[second+"/bin"]}) as {confirmation:string};
    await dependencyRequest({...add,prefix:second,roots:[second+"/bin"],confirm:other.confirmation});
    await fs.writeFile(home+"/latest","2.0.0");
    const report = await withDependencyChecks(result,[skill,"remio"]);
    expect(report.data).toMatchObject({dependencies:[
      {current:"1.0.0",update:"available",invocation:"unverified",prefix:first},
      {current:"1.0.0",update:"available",prefix:second},
    ]});
    const calls = () => fs.readFile(home+"/calls","utf8");
    expect((await calls()).match(/^view /gm)).toHaveLength(2);
    const update = {action:"update",skill,program};
    await expect(dependencyRequest({...update,skill:"remio"})).rejects.toThrow(/owner/);
    const { confirmation } = await dependencyRequest(update) as {confirmation:string};
    expect(confirmation).toBeTruthy();
    vi.stubEnv("PATH", second + "/bin");
    await expect(dependencyRequest({...update,confirm:confirmation})).rejects.toThrow(/changed/);
    expect(await calls()).not.toContain("install ");
    expect(await dependencyRequest({action:"check",skill})).toMatchObject({checks:[
      {prefix:first, located:false, effective:[second+"/bin/opencli"]},
      {prefix:second, located:true},
    ]});
    vi.stubEnv("PATH", first + "/bin");
    await fs.writeFile(home+"/latest","3.0.0");
    await expect(dependencyRequest({...update,confirm:confirmation})).rejects.toThrow(/changed/);
    expect(await calls()).not.toContain("install ");
    await fs.writeFile(home+"/latest","2.0.0");
    await fs.writeFile(home+"/noop","");
    await expect(dependencyRequest({...update,confirm:confirmation})).rejects.toThrow(/verification/);
    await fs.unlink(home+"/noop");
    expect(await dependencyRequest({...update,confirm:confirmation})).toMatchObject({version:"2.0.0"});
    const installedCalls = (await calls()).match(/^install .*$/gm);
    const current = await desktopSkills({ op: "dependencies", ...update });
    expect(current).toMatchObject({ confirmation: null, summary: expect.stringContaining("已是最新，无需升级") });
    expect(JSON.stringify(current)).not.toMatch(/\bready\b|install |2\.0\.0 → 2\.0\.0/);
    expect(await dependencyRequest(update)).toMatchObject({ confirmation: null, reason: "already-current", plan: null });
    await expect(dependencyRequest({ ...update, confirm: confirmation })).rejects.toThrow(/changed/);
    expect((await calls()).match(/^install .*$/gm)).toEqual(installedCalls);
    const config = home + "/.config/skill-flow/packages/" + program + ".json";
    const raw = await fs.readFile(config, "utf8");
    await fs.writeFile(config, raw + " ");
    const previous = await calls();
    await expect(dependencyRequest(update)).rejects.toThrow(/Review/);
    const reportAfter = await dependencyRequest({ action: "check", skill: "remio" });
    expect(reportAfter).toMatchObject({ checks: [{ installation: "unknown", update: "unknown" }] });
    expect(await calls()).toEqual(previous);
    await fs.writeFile(config, raw);
    await dependencyRequest({action:"transfer",skill,program,target:"remio"});
    await dependencyRequest({action:"unlink",skill,program});
    expect(await dependencyRequest({action:"usages",program})).toMatchObject({owner:"remio"});
    expect(await fs.readFile(config, "utf8")).toEqual(raw);
    expect(await fs.readFile(path.join(globalLayout(second,npm).instance,"package.json"),"utf8")).toContain("1.0.0");
  });
});
