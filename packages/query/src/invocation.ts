import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getTargetWriteRootCandidates } from "@skill-flow/integration/utils/constants";
import { isPathInside } from "@skill-flow/integration/utils/fs";
import type { StateStore } from "@skill-flow/storage/state-store";
import { content, prepare, read, replace } from "./codex-policy.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
type Flags = { manual: boolean; auto: boolean };
type Override = Partial<Flags>;
type Intent = { target: string; leafId: string; overrides: Override; sync: boolean; base: Flags };
const keys = { manual: "user-invocable", auto: "disable-model-invocation" };
const names = Object.keys(keys) as (keyof Flags)[];

// Only edit unambiguous boolean scalars. Preserve all other bytes, including CRLF.
export function invocationDoc(text: string, overrides: Override = {}) {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(nl);
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 1) throw Error("无法识别技能说明开头。");
  const flags = { manual: true, auto: true };
  const declared: Override = {};
  const additions: string[] = [];
  for (const name of names) {
    const key = keys[name];
    let found = false;
    for (let i = 1; i < end; i++) {
      const line = lines[i]!;
      if (/^(?:<<|[&*!{])/.test(line)) throw Error("技能说明使用了无法安全修改的格式。");
      if (!line.includes(key)) continue;
      const m = line.match(new RegExp("^(" + key + " *: *)(true|false)( +#.*| *)$"));
      if (!m || found) throw Error("调用选项不明确，请检查技能说明。");
      found = true;
      declared[name] = flags[name] = (m[2] === "true") === (name === "manual");
      if (overrides[name] !== undefined) lines[i] = m[1]! + String(overrides[name] === (name === "manual")) + m[3]!;
    }
    if (!found && overrides[name] !== undefined) additions.push(key + ": " + String(overrides[name] === (name === "manual")));
  }
  lines.splice(end, 0, ...additions);
  return { flags, declared, rendered: lines.join(nl) };
}

export async function privateRecord(store: StateStore, folder: string, id: string) {
  const dir = path.join(store.rootPath, folder);
  try {
    if (!(await fs.lstat(dir)).isDirectory()) throw Error("配置目录被重定向。");
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  return path.join(dir, hash(id) + ".json");
}

export async function claudeCopy(store: StateStore, leafId: string) {
  const state = await store.readStateReadonly();
  const leaf = state?.lockFile.leafInventory.find(l => l.id === leafId && l.valid);
  if (!state || !leaf) throw Error("未找到有效技能。");
  const source = state.manifest.sources.find(s => s.id === leaf.sourceId);
  const lock = state.lockFile.sources[leaf.sourceId];
  const rows = state.lockFile.projections.filter(p => p.leafId === leafId && p.sourceId === leaf.sourceId &&
    p.target === "claude-code" && !p.projectId && p.status === "active");
  const root = getTargetWriteRootCandidates("claude-code")[0];
  const row = rows[0];
  if (!source || !lock || source.ownership === "external" || lock.ownership === "external" || !root ||
    rows.length !== 1 || !row || row.strategy !== "copy" || row.targetRootPath !== root ||
    path.dirname(row.targetPath) !== root || state.lockFile.projections.some(p =>
      p !== row && p.targetPath === row.targetPath && p.status === "active")) {
    throw Error("仅可修改已启用的 Claude Code 全局独立副本。请先核对分发方式。");
  }
  const target = row.targetPath;
  const original = await fs.realpath(leaf.absolutePath);
  const actual = await fs.realpath(target);
  if (!(await fs.lstat(target)).isDirectory() || !(await fs.lstat(root)).isDirectory() ||
    path.dirname(actual) !== await fs.realpath(root) || actual === original || isPathInside(original, actual) ||
    isPathInside(actual, original) || isPathInside(await fs.realpath(store.rootPath), actual)) throw Error("不能更改共享目录。");
  const file = path.join(target, "SKILL.md");
  const base = await read(path.join(original, "SKILL.md"));
  if (base === null) throw Error("缺少来源文件。");
  const intentFile = await privateRecord(store, "claude-policies", leafId);
  const saved = await read(intentFile);
  const intent: Intent = saved === null ? { leafId, target, overrides: {}, sync: false, base: invocationDoc(base).flags } : JSON.parse(saved);
  if (intent.leafId !== leafId || intent.target !== target || typeof intent.sync !== "boolean" ||
    Object.entries(intent.overrides).some(([k,v]) => !Object.hasOwn(keys,k) || typeof v !== "boolean")) throw Error("偏好与当前副本不匹配。");
  const disk = await read(file);
  const doc = invocationDoc(base, intent.overrides);
  if (doc.rendered !== disk || JSON.stringify(await content(original, "", "SKILL.md")) !==
      JSON.stringify(await content(target, "", "SKILL.md"))) throw Error("副本或来源已被另外修改，已停止覆盖。");
  return { file, base, disk, intentFile, saved, intent, defaults: doc.flags, current: { ...doc.flags, ...intent.overrides } };
}

function codexModified(y: Awaited<ReturnType<typeof prepare>> | null) {
  return !!y && y.data.activeOverride && !y.data.conflict && y.disk === y.expectedDisk &&
    (y.data.disk !== (y.data.upstream.value ?? true) || Object.keys(y.intent?.ui ?? {}).length > 0);
}

export async function rule(store: StateStore, id: string, action?: string, expected?: string): Promise<{ manual:boolean; auto:boolean; manualDefault:boolean; autoDefault:boolean; sync:boolean; canSync:boolean; codex:boolean|null; token:string; modified:boolean }> {
  const c = await claudeCopy(store, id);
  const codex = await prepare(store,id,{ harness: "codex" }).catch(() => null);
  const canSync = !!codex && !codex.data.conflict && codex.disk === codex.expectedDisk &&
    (!codex.intent || c.intent.sync) && !Object.keys(codex.intent?.ui ?? {}).length;
  if (c.intent.sync && (!canSync || codex?.data.disk !== c.current.auto)) throw Error("Codex 设置发生变化，请先核对两个副本。");
  const token = hash(JSON.stringify([c, codex?.disk, codex?.saved]));
  if (!action) return { ...c.current, manualDefault: c.defaults.manual, autoDefault: c.defaults.auto,
    sync: c.intent.sync, canSync, codex: codex ? codex.data.disk ?? true : null, token,
    modified: names.some(n => c.current[n] !== c.defaults[n]) || (c.intent.sync && codexModified(codex)) };
  if (expected !== token) throw Error("设置已改变，请重新检查。");
  const overrides = { ...c.intent.overrides };
  let sync = c.intent.sync;
  if (action === "restore") { delete overrides.manual; delete overrides.auto; sync = false; }
  else if (action === "sync") sync = !sync;
  else if (action === "manual" || action === "auto") {
    if (c.current[action] !== c.defaults[action]) delete overrides[action];
    else overrides[action] = !c.current[action];
  } else throw Error("未知选项。");
  const changes: [string,string|null,string|null][] = [
    [c.file, c.disk, invocationDoc(c.base, overrides).rendered],
    [c.intentFile, c.saved, sync || Object.keys(overrides).length ? JSON.stringify({ ...c.intent, base:c.defaults, overrides, sync }) : null]
  ];
  if (sync || c.intent.sync) {
    if (!canSync) throw Error("Codex 缺少独立副本或已有单独偏好，已停止同步。");
    const auto = overrides.auto ?? c.defaults.auto;
    const y = await prepare(store,id,{ harness:"codex", mode: !sync ? "follow" : auto ? "auto" : "manual" });
    if (y.data.conflict || y.disk !== codex?.disk || y.saved !== codex?.saved) throw Error("Codex 偏好已改变。");
    changes.push([y.file,y.disk,y.next],[y.intentFile,y.saved,y.nextIntent]);
  }
  const applied: typeof changes = [];
  try {
    for (const change of changes) { await replace(...change); applied.push(change); }
    return await rule(store,id);
  } catch (error) {
    for (const [file,before,after] of applied.reverse()) await replace(file,after,before);
    throw error;
  }
}

export async function modifiedSkills(store: StateStore) {
  const result: Record<string,string[]> = Object.create(null);
  const state = await store.readStateReadonly();
  const pending = new Set<string>();
  for (const folder of ["claude-policies","codex-policies"]) {
    const dir = path.dirname(await privateRecord(store,folder,""));
    for (const file of await fs.readdir(dir).catch(() => [])) pending.add(file);
  }
  for (const l of state?.lockFile.leafInventory ?? []) {
    if (!pending.has(hash(l.id)+".json")) continue;
    const c = await claudeCopy(store,l.id).catch(() => null);
    const y = await prepare(store,l.id,{harness:"codex"}).catch(() => null);
    if ((c && names.some(n => c.current[n] !== c.defaults[n])) ||
      codexModified(y)) {
      const ids = result[l.sourceId] ??= [];
      if (!ids.includes(l.id)) ids.push(l.id);
    }
  }
  return result;
}
