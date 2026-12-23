import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getTargetWriteRootCandidates } from "@skill-flow/integration/utils/constants";
import { isPathInside } from "@skill-flow/integration/utils/fs";
import { StateStore } from "@skill-flow/storage/state-store";
import { interfaceField, interfaceKeys, policyDocument, type InterfaceValues } from "./codex-yaml.js";

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const field = "policy.allow_implicit_invocation";
const config = "agents/openai.yaml";
export type Options = { displayName?: string; shortDescription?: string; defaultPrompt?: string; clearUi?: boolean; harness: string; clientSupport?: string; mode?: string; confirm?: string; json?: boolean };
type Intent = { ui?: InterfaceValues; uiBase?: InterfaceValues; leafId: string; harness: "codex"; mode: "auto" | "manual"; base: boolean | null; target: string };

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function read(file: string) {
  const info = await stat(file);
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new Error("Unsafe or oversized policy file.");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await fs.readFile(file));
}

export async function replace(file: string, before: string | null, after: string | null) {
  if (before === after) return;
  const parent = path.dirname(file);
  await fs.mkdir(parent, { recursive: true });
  if ((await fs.lstat(parent)).isSymbolicLink() || await read(file) !== before) throw new Error("Changed after review.");
  if (after === null) return fs.unlink(file);
  const temp = file + "." + randomUUID();
  try {
    await fs.writeFile(temp, after, { flag: "wx", mode: (await stat(file))?.mode ?? 0o600 });
    if (await read(file) !== before) throw new Error("Changed during write.");
    await fs.rename(temp, file);
  } finally { await fs.unlink(temp).catch(() => undefined); }
}

// A policy override has no authority to reconcile Markdown, scripts or other assets.
export async function content(root: string, dir = "", ignore = config): Promise<string[]> {
  const parts: string[] = [];
  for (const name of (await fs.readdir(path.join(root, dir))).sort()) {
    const rel = path.join(dir, name);
    if (rel === ignore || rel === ".git") continue;
    const file = path.join(root, rel);
    const info = await fs.lstat(file);
    if (info.isDirectory()) parts.push(...await content(root, rel, ignore));
    else if (info.isFile()) parts.push(JSON.stringify([rel, hash(await fs.readFile(file))]));
    else throw new Error("Linked or special Skill assets require review.");
  }
  return parts;
}

export async function prepare(store: StateStore, leafId: string, options: Options) {
  const state = await store.readStateReadonly();
  const leaf = state?.lockFile.leafInventory.find(item => item.id === leafId);
  if (!state || !leaf?.valid) throw new Error("Unknown or invalid Skill leaf ID.");
  const source = state.manifest.sources.find(item => item.id === leaf.sourceId);
  const lock = state.lockFile.sources[leaf.sourceId];
  if (!source || !lock || source.ownership === "external" || lock.ownership === "external") {
    throw new Error("External or unknown ownership. Do not apply a managed override.");
  }
  const rows = state.lockFile.projections.filter(p => p.target === "codex" && p.sourceId === leaf.sourceId &&
    p.leafId === leafId && !p.projectId && p.status === "active");
  const row = rows[0];
  const root = getTargetWriteRootCandidates("codex")[0];
  if (!root || rows.length !== 1 || !row || row.strategy !== "copy" || path.dirname(row.targetPath) !== root ||
      row.targetRootPath !== root || state.lockFile.projections.some(p => p !== row && p.targetPath === row.targetPath && p.status === "active")) {
    throw new Error("Requires one independent, active, global Codex copy.");
  }
  const target = row.targetPath;
  const original = leaf.absolutePath;
  const actual = await fs.realpath(target);
  const upstream = await fs.realpath(original);
  if ((await fs.lstat(target)).isSymbolicLink() || (await fs.lstat(root)).isSymbolicLink() ||
      path.dirname(actual) !== await fs.realpath(root) || actual === upstream ||
      isPathInside(upstream, actual) || isPathInside(actual, upstream) ||
      isPathInside(await fs.realpath(store.rootPath), actual)) {
    throw new Error("Shared or redirected target.");
  }
  const intentDir = path.join(store.rootPath, "codex-policies");
  for (const dir of [intentDir, path.join(original, "agents"), path.join(target, "agents")]) {
    const info = await stat(dir);
    if (info && !info.isDirectory()) throw new Error("Unsafe policy directory.");
  }
  const intentFile = path.join(intentDir, hash(leafId) + ".json");
  const saved = await read(intentFile);
  const intent: Intent | null = saved === null ? null : JSON.parse(saved);
  if (saved !== null && (!intent || intent.harness !== "codex" || intent.leafId !== leafId ||
      intent.target !== actual || !["manual", "auto"].includes(intent.mode) ||
      !(intent.base === null || typeof intent.base === "boolean"))) throw new Error("Invalid or stale policy record.");
  const mode = options.mode ?? intent?.mode ?? "follow";
  if (!["follow", "auto", "manual"].includes(mode)) throw new Error("Choose follow, auto or manual.");
  const file = path.join(target, config);
  const [base, disk] = await Promise.all([read(path.join(original, config)), read(file)]);
  const from = policyDocument(base);
  const current = policyDocument(disk);
  const desired = mode === "follow" ? from.value : mode === "auto";
  const expected = intent ? intent.mode === "auto" : from.value;
  const sourceContent = await content(original);
  const targetContent = await content(target);
  const deep = !(await stat(path.join(original, "SKILL.md")))?.isFile() ||
    JSON.stringify(sourceContent) !== JSON.stringify(targetContent);
  const overridden = current.value !== expected && current.value !== from.value;
  const upstreamConflict = intent && mode !== "follow" && intent.base !== from.value && from.value !== desired;
  const supplied = { display_name: options.displayName, short_description: options.shortDescription, default_prompt: options.defaultPrompt };
  if (Object.values(supplied).some(v => v !== undefined) && (mode === "follow" || options.clearUi)) {
    throw new Error("Set UI fields with auto or manual. Use --clear-ui alone to clear them.");
  }
  if (options.clearUi && !options.mode) throw new Error("Specify --mode with --clear-ui.");
  const ui: InterfaceValues = mode === "follow" || options.clearUi ? {} : { ...intent?.ui };
  const uiBase: InterfaceValues = {};
  let uiConflict: string | null = null;
  let next = current.render(desired);
  let expectedDisk = from.render(expected);
  const replayUi: string[] = [];
  for (const key of interfaceKeys) {
    const value = supplied[key];
    if (value !== undefined) ui[key] = value;
    const previous = intent?.ui?.[key];
    const wanted = ui[key];
    if (previous === undefined && wanted === undefined) continue;
    for (const text of [previous, wanted]) {
      if (text !== undefined && (typeof text !== "string" || !text.trim() || /[\r\n\0]/.test(text) || text.length > 512)) {
        throw new Error("Supply a nonempty single-line UI value (at most 512 characters).");
      }
    }
    const old = interfaceField(base, key).value;
    const observed = interfaceField(disk, key).value;
    const prior = previous === undefined ? old : JSON.stringify(previous);
    if (observed !== old && observed !== prior) uiConflict = "edited-interface." + key;
    if (previous !== undefined && wanted !== undefined && (intent?.uiBase?.[key] ?? null) !== old &&
        old !== JSON.stringify(wanted)) uiConflict = "upstream-interface." + key;
    expectedDisk = interfaceField(expectedDisk, key).render(prior);
    next = interfaceField(next, key).render(wanted === undefined ? old : JSON.stringify(wanted));
    if (wanted !== undefined) {
      if (old !== null) uiBase[key] = old;
      replayUi.push("--" + key.replaceAll("_", "-"), wanted);
    }
  }
  const conflict = deep ? "deep-change" : overridden ? "edited-field" : upstreamConflict ? "upstream-field" : uiConflict;
  const nextIntent = mode === "follow" ? null : JSON.stringify({
    leafId, harness: "codex", mode, base: from.value, target: actual, ...(Object.keys(ui).length ? { ui, uiBase } : {}),
  }) + "\n";
  const writes = next !== disk || saved !== nextIntent;
  const data = {
    leafId, harness: "codex", field, target: file,
    upstream: { value: from.value, revision: lock.revision, digest: base === null ? null : hash(base) },
    interface: { before: intent?.ui ?? {}, after: ui },
    intent: intent?.mode ?? "follow", requested: mode, desired, disk: current.value,
    activeOverride: !!intent && current.value === expected,
    drift: { controlledField: overridden, otherFields: disk !== expectedDisk && disk !== base, deep },
    conflict, writes: !conflict && writes,
    clientSupport: options.clientSupport ?? "unknown",
    recognition: "unverified", invocation: "unverified",
    verify: {
      explicit: "In a fresh client session select $" + leaf.linkName + " and inspect the loaded Skill path.",
      implicit: "In separate fresh sessions compare an unnamed matching request with an unrelated control. Check invocation evidence.",
      expected: desired === false ? "manual-only" : desired === true ? "eligible-for-implicit" : "client-default",
    },
    replay: ["policy", leafId, "--harness", "codex", "--mode", mode, ...replayUi, "--json"],
  };
  const confirmation = !conflict && writes && options.mode
    ? hash(JSON.stringify([data, disk, saved, sourceContent, (await fs.stat(target)).ino])) : null;
  return { data, confirmation, file, disk, next, intentFile, saved, nextIntent, base, intent, expectedDisk };
}
