import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export type SkillRef = { sourceId: string; leafId: string };
export type Usage = SkillRef & { role: "primary" | "companion" };
export type Program = {
  instance: string;
  // Only a pointer and review pin. Never copy package recipes into the graph.
  document: string | null;
  review: string | null;
  owner: string;
  usages: Usage[];
};
export type Dependencies = {
  version: 1;
  programs: Program[];
  links: { from: SkillRef; to: SkillRef }[];
};

function valid(value: unknown): asserts value {
  if (!value) throw Error("Invalid skill dependency registry. Restore it before editing.");
}
function name(s: unknown): s is string {
  return typeof s === "string" && !!s && !/[\x00-\x1f]/.test(s);
}
function skill(ref: SkillRef) {
  valid(ref && name(ref.leafId) && name(ref.sourceId));
}

export function closure(graph: Dependencies, roots: string[]) {
  const seen = new Set(roots);
  for (const id of seen) {
    for (const { from, to } of graph.links) if (from.leafId === id) seen.add(to.leafId);
  }
  return seen;
}

function validate(g: Dependencies) {
  valid(g.version === 1 && Array.isArray(g.programs) && Array.isArray(g.links));
  const instances = new Set<string>();
  const docs = new Set<string>();
  for (const p of g.programs) {
    valid(name(p.instance) && !instances.has(p.instance));
    instances.add(p.instance);
    if (p.document !== null) {
      valid(name(p.document) && !docs.has(p.document) && name(p.review));
      docs.add(p.document);
    } else valid(p.review === null);
    valid(Array.isArray(p.usages) && p.usages.some(u => u.leafId === p.owner));
    const ids = new Set<string>();
    for (const u of p.usages) {
      skill(u);
      valid(["primary", "companion"].includes(u.role) && !ids.has(u.leafId));
      ids.add(u.leafId);
    }
  }
  for (const { from, to } of g.links) {
    skill(from);
    skill(to);
    if (closure(g, [to.leafId]).has(from.leafId)) throw Error("Skill dependency cycle.");
  }
}

const file = (root: string) => path.join(root, "skill-dependencies.json");
export async function dependencies(root: string): Promise<Dependencies> {
  const raw = await fs.readFile(file(root), "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (raw === null) return { version: 1, programs: [], links: [] };
  const graph = JSON.parse(raw);
  validate(graph);
  return graph;
}

// Call under StateStore.withMutationLock, including the preceding read.
export async function saveDependencies(root: string, graph: Dependencies) {
  validate(graph);
  const tmp = file(root) + "." + randomUUID();
  await fs.writeFile(tmp, JSON.stringify(graph, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try { await fs.rename(tmp, file(root)); }
  finally { await fs.rm(tmp, { force: true }); }
}

export function protectedSources(g: Dependencies) {
  return new Set([...g.programs.flatMap(p => p.usages), ...g.links.flatMap(l => [l.from, l.to])]
    .map(skill => skill.sourceId));
}

export async function removalConflict(root: string, ids: string[]) {
  const protectedIds = protectedSources(await dependencies(root));
  const blocked = ids.filter(id => protectedIds.has(id));
  return blocked.length ? {
    code: "SKILL_DEPENDENCIES_IN_USE",
    message: "Transfer shared maintenance and unlink dependencies before removing: " + blocked.join(", "),
  } : null;
}
