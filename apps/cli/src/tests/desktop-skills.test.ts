import { describe, expect, test, vi } from "vitest";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SkillFlowApp } from "@skill-flow/query/runtime";
import { StateStore } from "@skill-flow/storage/state-store";
import { invocationDoc, modifiedSkills, privateRecord, rule } from "@skill-flow/query/invocation";
import { createRepo, git, skillDoc, useSkillFlowSandbox } from "./test-helpers.js";
import { desktopSkills } from "../desktop-skills.js";

describe.sequential("native skill controls", () => {
  const sandbox = useSkillFlowSandbox();

  async function setup(gitSource = false) {
    const repo = await createRepo(sandbox.sandboxRoot, {"demo/SKILL.md":skillDoc("demo","Short local example.")});
    const app = new SkillFlowApp();
    expect((await app.addSource(gitSource ? pathToFileURL(repo).href : repo,{sourceIdOverride:"sample",project:false})).ok).toBe(true);
    const store = new StateStore(sandbox.stateRoot);
    const state = await store.readState();
    const leaf = state.lockFile.leafInventory.find(l=>l.sourceId==="sample")!;
    const pref = {strategy:"copy",reason:"user",updatedAt:new Date().toISOString()} as const;
    state.preferences.targetStrategyOverrides={codex:pref,"claude-code":pref};
    await store.writeState(state);
    expect((await app.applyDraft("sample",{selectedLeafIds:[leaf.id],enabledTargets:["claude-code","codex"]})).ok).toBe(true);
    const toggle = async(action:string) => rule(store,leaf.id,action,(await rule(store,leaf.id)).token);
    return {app,repo,store,leaf,toggle, file:path.join(process.env.SKILL_FLOW_TARGET_CLAUDE_CODE!,"demo/SKILL.md")};
  }

  test("defaults, negation, comments, ambiguous scalars and body",()=>{
    const md = "---\r\nuser-invocable: false # menu\r\n---\r\ntext";
    expect(invocationDoc(md).flags).toEqual({manual:false,auto:true});
    expect(invocationDoc(md,{manual:true,auto:false}).rendered).toBe(md.replace("false # menu","true # menu\r\ndisable-model-invocation: true"));
    expect(()=>invocationDoc("---\nuser-invocable: false\nuser-invocable: true\n---")).toThrow();
  });

  test("one modified skill for two targets, stale edit refused, exact restoration",async()=>{
    const {toggle,leaf,store,file}=await setup();
    const base=await fs.readFile(file,"utf8");
    await toggle("sync");
    expect(await modifiedSkills(store)).toEqual({});
    await toggle("sync");
    const old=await rule(store,leaf.id);
    expect((await toggle("manual")).manual).toBe(false);
    await expect(rule(store,leaf.id,"auto",old.token)).rejects.toThrow();
    await toggle("auto");
    expect((await toggle("sync")).codex).toBe(false);
    expect(await modifiedSkills(store)).toEqual({sample:[leaf.id]});
    expect(await fs.readFile(path.join(leaf.absolutePath,"SKILL.md"),"utf8")).toBe(base);
    await toggle("restore");
    expect(await fs.readFile(file,"utf8")).toBe(base);
    expect(await modifiedSkills(store)).toEqual({});
    await fs.appendFile(file,"local edit");
    await expect(toggle("auto")).rejects.toThrow();
    expect(await fs.readFile(file,"utf8")).toContain("local edit");
  });

  test.each([false, true])("real dual replay needs approval and blocks conflicting upstream changes (Git source: %s)",async(gitSource)=>{
    const {app,repo,toggle,store,leaf,file}=await setup(gitSource);
    await toggle("auto");
    await toggle("sync");
    const incoming=path.join(repo,"demo/SKILL.md");
    const commit=()=>{git(repo,["add","."]);git(repo,["commit","-m","fixture"]);};
    await fs.appendFile(incoming,"\nnew body\n");commit();
    const beforeState=await store.readState();
    const beforeFiles=(await fs.readdir(sandbox.stateRoot,{recursive:true})).sort();
    const check=await app.previewUpdateCheck({sourceIds:["sample"]});
    expect(check.ok, JSON.stringify(check.errors)).toBe(true);
    if(!check.ok)return;
    expect(check.data.codexReplay?.items).toHaveLength(2);
    expect(await store.readState()).toEqual(beforeState);
    expect((await fs.readdir(sandbox.stateRoot,{recursive:true})).sort()).toEqual(beforeFiles);
    expect((await app.updateSources(["sample"])).errors[0]?.code).toBe("CODEX_REPLAY_CONFIRMATION_REQUIRED");
    const updated=await app.updateSources(["sample"],undefined,{confirmPolicies:check.data.codexReplay!.confirmation});
    expect(updated.ok,JSON.stringify(updated.errors)).toBe(true);
    expect(await fs.readFile(file,"utf8")).toContain("new body");
    expect((await rule(store,leaf.id)).codex).toBe(false);
    const unchangedFiles=(await fs.readdir(sandbox.stateRoot,{recursive:true})).sort();
    const unchanged=await app.previewUpdateCheck({sourceIds:["sample"]});
    expect(unchanged.ok,JSON.stringify(unchanged.errors)).toBe(true);
    if(unchanged.ok) {
      expect(unchanged.data.status).toBe("up-to-date");
      expect(unchanged.data.codexReplay?.items).toHaveLength(2);
    }
    expect((await fs.readdir(sandbox.stateRoot,{recursive:true})).sort()).toEqual(unchangedFiles);
    await fs.writeFile(incoming,(await fs.readFile(incoming,"utf8")).replace("---\n","---\ndisable-model-invocation: false\n"));commit();
    expect((await app.previewUpdateCheck({sourceIds:["sample"]})).errors[0]?.code).toBe("CODEX_REPLAY_BLOCKED");
  });

  test("reviewed fixtures distinguish installation and unverified ownership without running an installer", async()=>{
    const home=await fs.realpath(sandbox.sandboxRoot);
    const manager="#!/bin/sh\ncase $1 in list) echo demo 1.2 ;; outdated) exit 0 ;; *) touch \"$HOME/wrote\"; exit 91 ;; esac\n";
    const bin=path.join(home,".local/bin");
    const docs=path.join(home,".config/skill-flow/packages");
    const app=path.join(home,"demo.app");
    await fs.mkdir(docs,{recursive:true});
    await fs.mkdir(bin,{recursive:true});
    await fs.mkdir(app);
    await fs.writeFile(path.join(bin,"brew"),manager,{mode:0o700});
    vi.stubEnv("HOME",home);
    try {
      const invoke=(query:string,review?:string)=>desktopSkills({op:"tool",query,...(review?{review}:{})});
      expect(await invoke("https://githubXcom/Panniantong/Agent-Reach")).toEqual({matched:false});
      for (const name of ["demo","fresh"]) {
        const doc={manager:"brew",managerSha256:createHash("sha256").update(manager).digest("hex"),package:name,
          source:name,install:["install","--cask",name],update:["upgrade","--cask",name],check:["list","--cask","--versions"],
          app:{path:path.join(home,name+".app"),bundleId:"local.test",launcher:"Contents/Helpers/tool"},
          cli:[{name:"tool",entry:"desktop",roots:[bin]}],skills:[]};
        const file=path.join(docs,name+".json");
        await fs.writeFile(file,JSON.stringify(doc),{mode:0o600});
        const preview=await invoke(name);
        if(!("review" in preview) || !preview.review)throw Error("missing review");
        const checked=await invoke(name,preview.review);
        if(name==="demo") {
          expect(checked).toMatchObject({message:expect.stringContaining("无法核实应用身份")});
          expect(checked).not.toHaveProperty("confirm");
        } else expect(checked).toMatchObject({action:"install",confirm:expect.any(String)});
        await fs.appendFile(file," ");
        await expect(invoke(name,preview.review)).rejects.toThrow();
      }
      await expect(fs.stat(path.join(home,"wrote"))).rejects.toMatchObject({code:"ENOENT"});
    } finally {vi.unstubAllEnvs();}
  });

  test("a reviewed Git package never falls through to a provider or GUI install", async () => {
    const home = await fs.realpath(sandbox.sandboxRoot);
    const dir = path.join(home, ".config/skill-flow/packages");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "agent-reach.json");
    const doc = { manager:"uv", managerSha256:"a".repeat(64), package:"agent-reach",
      source:"git+ssh://git@example.test/team/fork.git@trunk", git:{module:"other",commit:"b".repeat(40)},
      check:["tool","list","--show-paths"], install:[], update:[], skills:[],
      cli:[{entry:"shell",name:"agent-reach",roots:[home]}] };
    vi.stubEnv("HOME", home);
    try {
      await fs.writeFile(file, JSON.stringify(doc), { mode:0o600 });
      for (const query of ["agent-reach", "https://github.com/Panniantong/Agent-Reach"]) {
        const result = await desktopSkills({op:"tool", query, confirm:"stale", action:"install"});
        expect(result).toMatchObject({matched:true,detail:expect.stringContaining(doc.source)});
        expect(result).not.toHaveProperty("confirm");
        expect(result).not.toHaveProperty("next");
      }
      await fs.writeFile(file, JSON.stringify({...doc,update:["tool","upgrade","agent-reach"]}));
      await expect(desktopSkills({op:"tool", query:"agent-reach"})).rejects.toThrow();
    } finally { vi.unstubAllEnvs(); }
  });

  test("baseline unknown is independent of success, save is explicit and stale writes fail",async()=>{
    const {store}=await setup();
    const s=await store.readState();
    const source=s.manifest.sources.find(x=>x.id==="sample")!;
    source.kind="git";source.locator="https://git.example.test/mine/sample";
    await store.writeState(s);
    const file=await privateRecord(store,"upstreams","sample");
    const config={sourceId:"sample",locator:source.locator,comparisons:[],upstream:{url:"https://git.example.test/org/sample",ref:"main"}};
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file,JSON.stringify(config));
    vi.stubEnv("GIT_ALLOW_PROTOCOL","file");
    try {
      const result=await desktopSkills({op:"upstream",id:"sample"});
      expect(result).toMatchObject({changed:0,unknown:1,incomplete:true});
      expect(await fs.readFile(file,"utf8")).toBe(JSON.stringify(config));
      if(!("token" in result))throw Error("missing token");
      const payload={op:"saveUpstream",id:"sample",token:result.token,name:"second",url:"https://git.example.test/org/other",
        ref:"main",platform:"forgejo",baseline:"d".repeat(40),add:true};
      await desktopSkills(payload);
      await expect(desktopSkills(payload)).rejects.toThrow();
      expect(JSON.parse(await fs.readFile(file,"utf8")).comparisons[0].baseline).toBe(payload.baseline);
      expect((await store.readState()).manifest).toEqual(s.manifest);
    } finally {vi.unstubAllEnvs();}
  });
});
