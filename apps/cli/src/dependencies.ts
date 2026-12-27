import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import type { StateStore } from "@skill-flow/storage/state-store";
import { dependencies, saveDependencies, type Dependencies, type Program } from "@skill-flow/storage/skill-dependencies";
import { candidates, inspect } from "./commands/external-check.js";
import { checks, digest, reviewedConfig, type PackageConfig } from "./commands/package-config.js";

export type Request = {
  action: string;
  skill?: string;
  target?: string;
  program?: string;
  role?: string;
  confirm?: string;
  npm?: string;
  bin?: string;
  prefix?: string;
  roots?: string[];
};

export function instancePath(file: string) {
  return path.win32.isAbsolute(file) && !file.startsWith("/") ?
    path.win32.normalize(file).toLowerCase() : path.normalize(file);
}

export async function installation(config: PackageConfig) {
  if (config.app) return instancePath(await fs.realpath(config.app.path));
  const instances = new Set<string>();
  for (const row of config.cli) {
    const { selected } = await candidates(row.roots.map(root => path.join(root, row.name)), true);
    if (!selected?.realPath || selected.problem) throw Error("Cannot verify effective executable.");
    let file = selected.realPath;
    if (config.manager === "npm") {
      const marker = path.sep + path.join("node_modules", config.package) + path.sep;
      const i = file.lastIndexOf(marker);
      if (i < 0) throw Error("Executable is outside the global package.");
      file = file.slice(0, i + marker.length - 1);
    }
    instances.add(instancePath(file));
  }
  if (instances.size !== 1) throw Error("Multiple installations in one document.");
  return [...instances][0]!;
}

export function attach(graph: Dependencies, identity: Omit<Program, "owner" | "usages">, skill: {
  sourceId: string; leafId: string;
}, role: string): void {
  if (role !== "primary" && role !== "companion") throw Error("Choose primary or companion.");
  // A raw launcher must not create a second owner inside a registered bundle/package.
  const contains = (root: string, file: string) => file.startsWith(root + path.sep);
  let p = graph.programs.find(item => item.instance === identity.instance);
  if (!identity.document) {
    const managed = graph.programs.find(item => item.document && contains(item.instance, identity.instance));
    if (managed) return attach(graph, managed, skill, role);
  } else if (graph.programs.some(item => !item.document && contains(identity.instance, item.instance))) {
    throw Error("Unlink the local executable before adopting its package.");
  }
  if (!p) {
    p = { ...identity, owner: skill.leafId, usages: [] };
    graph.programs.push(p);
  }
  if (p.document !== identity.document || p.review !== identity.review) {
    throw Error("Installation already tracked. Link its original record or unlink first.");
  }
  const use = p.usages.find(u => u.leafId === skill.leafId);
  if (use) use.role = role;
  else p.usages.push({ ...skill, role });
}

export async function relationships(store: StateStore, q: Request) {
  const graph = await dependencies(store.rootPath);
  const state = await store.readStateReadonly();
  const choices = (state?.lockFile.leafInventory ?? []).filter(x => x.valid)
    .map(x => ({ leafId: x.id, sourceId: x.sourceId, title: x.title }));
  function ref(id?: string) {
    const leaf = choices.find(x => x.leafId === id);
    if (!leaf) throw Error("Choose a valid Skill leaf ID.");
    return { sourceId: leaf.sourceId, leafId: leaf.leafId };
  }
  const p = graph.programs.find(x => x.document === q.program || x.instance === q.program);
  if (q.action === "usages") {
    if (!p) throw Error("Unknown installation.");
    return p;
  }
  if (q.action === "list") {
    const files = await fs.readdir(path.join(os.homedir(), ".config/skill-flow/packages")).catch(() => []);
    const documents = files.filter(x => /^[a-z0-9][a-z0-9._+-]*\.json$/i.test(x)).map(x => x.slice(0, -5));
    return {
      choices,
      programs: graph.programs.filter(x => !q.skill || x.usages.some(u => u.leafId === q.skill)),
      links: graph.links.filter(l => !q.skill || l.from.leafId === q.skill || l.to.leafId === q.skill),
      available: [...new Set([...graph.programs.map(x => x.document ?? x.instance), ...documents])],
    };
  }
  if (!q.skill) throw Error("Skill ID required.");
  if (q.action === "unlink") {
    // Allow repairing stale edges even after a checkout loses a leaf.
    if (q.target && !q.program) {
      graph.links = graph.links.filter(l => l.from.leafId !== q.skill || l.to.leafId !== q.target);
    } else if (p && !q.target) {
      if (p.owner === q.skill && p.usages.length > 1) throw Error("Transfer maintenance first.");
      p.usages = p.usages.filter(u => u.leafId !== q.skill);
      graph.programs = graph.programs.filter(x => x.usages.length);
    } else throw Error("Choose a single dependency.");
  } else if (q.action === "transfer") {
    if (!p || q.skill !== p.owner || !p.usages.some(u => u.leafId === q.target)) {
      throw Error("Only the current owner may transfer to a user of this installation.");
    }
    p.owner = ref(q.target).leafId;
  } else {
    const skill = ref(q.skill);
    const role = q.role ?? "companion";
    if (q.action === "link" && q.target && !q.program) {
      const to = ref(q.target);
      if (!graph.links.some(l => l.from.leafId === q.skill && l.to.leafId === q.target)) {
        graph.links.push({ from: skill, to });
      }
    } else if (q.action === "link" && p && !q.target) {
      if (q.confirm !== undefined || (p.document && (await reviewedConfig(p.document)).review !== p.review)) {
        throw Error("Reference changed. Review the original package.");
      }
      attach(graph, p, skill, role);
    } else if ((q.action === "add" || q.action === "link") && q.program && !q.target) {
      if (path.isAbsolute(q.program)) {
        const file = await inspect(q.program, true);
        if (!file?.realPath || file.problem) throw Error("Executable unavailable.");
        attach(graph, { document: null, review: null, instance: instancePath(file.realPath) }, skill, role);
      } else {
        const doc = await reviewedConfig(q.program);
        const instance = await installation(doc.config);
        const preview = { skill, role, instance, document: q.program, ...doc, checks: checks(doc.config) };
        const confirmation = digest(JSON.stringify(preview));
        if (!q.confirm) return { ...preview, confirmation };
        if (confirmation !== q.confirm) throw Error("Review changed.");
        attach(graph, { document: q.program, review: doc.review, instance }, skill, role);
      }
    } else throw Error("Choose one program or Skill.");
  }
  await saveDependencies(store.rootPath, graph);
  return { saved: true };
}
