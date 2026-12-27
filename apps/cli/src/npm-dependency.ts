import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { StateStore } from "@skill-flow/storage/state-store";
import { dependencies, saveDependencies } from "@skill-flow/storage/skill-dependencies";
import { candidates, inspect } from "./commands/external-check.js";
import { resolveTool } from "./commands/external-install.js";
import { digest, runManager, validate, type PackageConfig } from "./commands/package-config.js";
import { observe } from "./commands/package-observation.js";
import { attach, installation, type Request } from "./dependencies.js";

export function globalLayout(prefix: string, name: string) {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(prefix);
  const platform = windows ? path.win32 : path.posix;
  if (!platform.isAbsolute(prefix)) throw Error("Absolute npm prefix required.");
  return {
    bin: windows ? platform.normalize(prefix) : platform.join(prefix, "bin"),
    instance: platform.join(prefix, windows ? "node_modules" : "lib/node_modules", name),
  };
}

// Only allow verified global packages, never an inferred prefix from a local node_modules.
export async function verifyNpm(c: PackageConfig, executable: string, instance: string) {
  const prefix = (await runManager(c, executable, ["prefix", "-g"])).trim();
  if (!path.isAbsolute(prefix) || await fs.realpath(prefix) !== prefix ||
      (c.prefix && c.prefix !== prefix) || globalLayout(prefix, c.package).instance !== instance ||
      await fs.realpath(instance) !== instance) throw Error("Original npm prefix does not match.");
  const manifest = JSON.parse(await fs.readFile(path.join(instance, "package.json"), "utf8"));
  if (manifest.name !== c.package || typeof manifest.version !== "string") throw Error("Invalid package.");
  return { prefix, version: manifest.version as string };
}

export async function adoptNpm(store: StateStore, q: Request) {
  const state = await store.readStateReadonly();
  const leaf = state?.lockFile.leafInventory.find(l => l.valid && l.id === q.skill);
  if (!leaf || !q.npm || !q.bin || !q.prefix || !path.isAbsolute(q.prefix) || q.program || q.target) {
    throw Error("Select a Skill, npm package, executable name and original absolute prefix.");
  }
  if (process.platform === "win32") throw Error("Windows launcher verification is unavailable.");
  const prefix = await fs.realpath(q.prefix);
  const layout = globalLayout(prefix, q.npm);
  const executable = await resolveTool("npm");
  const manager = executable && await inspect(executable, true);
  if (!manager || manager.problem || !manager.sha256) throw Error("npm manager unavailable.");
  const config: PackageConfig = {
    manager: "npm", managerSha256: manager.sha256, prefix, package: q.npm, source: q.npm,
    install: ["install", "-g", q.npm], update: ["install", "-g", q.npm + "@latest"],
    check: ["ls", "-g", "--depth=0", "--json", "--long"], skills: [],
    cli: [{ name: q.bin, entry: "shell", roots: q.roots ?? [...new Set((process.env.PATH ?? "").split(path.delimiter).filter(dir => path.isAbsolute(dir)))] }],
  };
  validate(config);
  const instance = await installation(config);
  if (instance !== layout.instance) throw Error("First executable does not belong to this prefix.");
  const lookup = await candidates(config.cli[0]!.roots.map(root => path.join(root, q.bin!)), true);
  if (lookup.shadowed.length) throw Error("Conflicting executable search paths.");
  const manifest = JSON.parse(await fs.readFile(path.join(instance, "package.json"), "utf8"));
  if (manifest.name !== q.npm || typeof manifest.version !== "string") throw Error("Invalid package.");
  const graph = await dependencies(store.rootPath);
  const known = graph.programs.find(p => p.instance === instance);
  if (known) throw Error("Already tracked. Link " + (known.document ?? instance));
  const document = "npm-" + digest(instance).slice(0, 24);
  const dir = path.join(await fs.realpath(os.homedir()), ".config/skill-flow/packages");
  const file = path.join(dir, document + ".json");
  if (await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  })) throw Error("Existing package record. Link " + document);
  const skill = { sourceId: leaf.sourceId, leafId: leaf.id };
  const role = q.role ?? "companion";
  const preview = { document, instance, skill, role, executable, config, current: manifest.version, lookup,
    impact: "Verify the npm receipt and register this installation for checks. No install or upgrade." };
  const confirmation = digest(JSON.stringify(preview));
  if (q.confirm === undefined) return { ...preview, confirmation };
  if (q.confirm !== confirmation) throw Error("Adoption plan changed.");
  const disk = await verifyNpm(config, executable, instance);
  const before = await observe(config, executable);
  if (before.owner.state !== "installed" || before.owner.version !== disk.version ||
      before.cli.some(x => x.status !== "located")) throw Error("Unverified npm receipt or conflicting lookup.");
  const raw = JSON.stringify(config, null, 2) + "\n";
  attach(graph, { instance, document, review: digest(raw) }, skill, role);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (await fs.realpath(dir) !== dir) throw Error("Unsafe package directory.");
  await fs.writeFile(file, raw, { flag: "wx", mode: 0o600 });
  try { await saveDependencies(store.rootPath, graph); }
  catch (e) {
    if (await fs.readFile(file, "utf8") === raw) await fs.unlink(file);
    throw e;
  }
  return { saved: true, document, instance, version: disk.version, invocation: "unverified" };
}
