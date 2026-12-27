import { getStateRoot } from "@skill-flow/integration/utils/constants";
import { StateStore } from "@skill-flow/storage/state-store";
import { closure, dependencies, type Program } from "@skill-flow/storage/skill-dependencies";
import { digest, reviewedConfig, runManager } from "./commands/package-config.js";
import { applyPackage, packagePreview } from "./commands/external-package.js";
import { inspect } from "./commands/external-check.js";
import { applyGit } from "./git-package.js";
import { installation, relationships, type Request } from "./dependencies.js";
import { adoptNpm, verifyNpm } from "./npm-dependency.js";

function compare(current: string, latest: string) {
  const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  if (!stable.test(current) || !stable.test(latest)) return "unknown";
  const target = latest.split(".");
  for (const [i, part] of current.split(".").entries()) {
    const diff = BigInt(target[i]!) - BigInt(part);
    if (diff) return diff > 0 ? "available" : "ahead";
  }
  return "current";
}

async function inspectProgram(p: Program, action: "check" | "update", confirm?: string) {
  const { instance, document, owner, usages } = p;
  if (!document || !p.review) throw Error("No reviewed package.");
  const { config, plan } = await packagePreview(document, { action, review: p.review });
  const { before, executable } = plan;
  const located = before.cli.every(entry => entry.status === "located");
  const current = before.owner.version;
  let latest: string | null = null;
  let update = plan.git ? (plan.git.current ? "current" : "available") :
    before.owner.outdated === undefined ? "unknown" : before.owner.outdated ? "available" : "current";
  let prefix = config.prefix;
  if (located && await installation(config) !== instance) throw Error("Installation moved.");
  if (config.manager === "npm" && located && current) {
    const disk = await verifyNpm(config, executable, instance);
    if (disk.version !== current) throw Error("npm version disagrees with disk.");
    prefix = disk.prefix;
    try {
      const raw = JSON.parse(await runManager(config, executable, ["view", config.package + "@latest", "version", "--json"]));
      const value = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
      if (typeof value === "string") {
        update = compare(current, value);
        if (update !== "unknown") latest = value;
      }
    } catch { update = "unknown"; }
  }
  const summary = {
    instance, document, owner, usages, manager: config.manager, package: config.package,
    installation: before.owner.state, current, latest, update, prefix, located,
    effective: before.cli.map(x => x.lookup.selected?.path ?? null), invocation: "unverified",
    running: before.app?.running ?? null, reason: located ? plan.reason : "cli-ownership-unverified",
  };
  if (action === "check") return { ...summary, checked: true };
  if (located && update === "current" && (config.manager === "npm" || plan.reason === "already-current")) {
    if (confirm !== undefined) throw Error("Update unavailable or preview changed.");
    return { ...summary, reason: "already-current", plan: null, confirmation: null };
  }
  if (config.prefix && latest) plan.args = ["install", "-g", config.package + "@" + latest];
  const allowed = located && !!plan.confirmation && (config.manager !== "npm" || update === "available");
  const preview = { ...summary, plan: { ...plan, confirmation: null } };
  const confirmation = allowed ? digest(JSON.stringify(preview)) : null;
  if (confirm === undefined) return { ...preview, confirmation };
  if (!confirmation || confirm !== confirmation || (await reviewedConfig(document)).review !== plan.review) {
    throw Error("Update unavailable or preview changed.");
  }
  if (config.git && plan.git) {
    const { data, code } = await applyGit({ config, action, review: plan.review, executable, before, file: plan.file }, plan.git);
    if (code) throw Error("Git transaction incomplete: " + data.status);
    return data;
  }
  const { data, code } = await applyPackage(prefix ? { ...config, prefix } : config, plan, action);
  if (code || data.after.cli.some(x => x.status !== "located") ||
      await installation(config) !== instance || (latest && (data.after.owner.version !== latest ||
        (await verifyNpm(config, executable, instance)).version !== latest))) {
    throw Error("Update or verification failed. Inspect the original installation for partial changes.");
  }
  return { saved: true, instance, version: data.after.owner.version, invocation: "unverified" };
}

export async function checkDependencies(store: StateStore, sources?: string[], skill?: string) {
  const graph = await dependencies(store.rootPath);
  const refs = [...graph.programs.flatMap(x => x.usages), ...graph.links.map(l => l.from)];
  const selected = closure(graph, skill ? [skill] : refs
    .filter(r => !sources?.length || sources.includes(r.sourceId)).map(r => r.leafId));
  const rows = [];
  for (const p of graph.programs) {
    if (!p.usages.some(u => selected.has(u.leafId))) continue;
    try {
      if (p.document) rows.push(await inspectProgram(p, "check"));
      else {
        const file = await inspect(p.instance, true);
        rows.push({ ...p, installation: !file ? "absent" : file.problem ? "unknown" : "installed",
          current: null, update: "unmanaged", invocation: "unverified" });
      }
    } catch (error) {
      rows.push({ ...p, installation: "unknown", update: "unknown", invocation: "unverified",
        reason: error instanceof Error ? error.message : "Inspection failed." });
    }
  }
  return rows;
}

export async function withDependencyChecks<T extends { ok: boolean; data?: object }>(
  result: T, sources?: string[],
) {
  if (!result.ok || !result.data) return result;
  const rows = await checkDependencies(new StateStore(getStateRoot()), sources);
  return rows.length ? { ...result, data: { ...result.data, dependencies: rows } } : result;
}

export async function dependencyRequest(q: Request) {
  const store = new StateStore(getStateRoot());
  if (q.action === "check") return { checks: await checkDependencies(store, undefined, q.skill) };
  if (q.action === "list" || q.action === "usages") return relationships(store, q);
  return store.withMutationLock(async () => {
    if (q.action === "add" && q.npm) return adoptNpm(store, q);
    if (q.action === "update") {
      const graph = await dependencies(store.rootPath);
      const p = graph.programs.find(x => x.document === q.program || x.instance === q.program);
      if (!p || p.owner !== q.skill) throw Error("Choose one program and its maintenance owner.");
      return inspectProgram(p, "update", q.confirm);
    }
    return relationships(store, q);
  });
}
