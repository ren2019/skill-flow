import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import type { Observation } from "./package-observation.js";
import { candidates, inspect } from "./external-check.js";
import { assertNoPackage, resolveTool } from "./external-install.js";

type Entry = { entry: string; name: string; roots: string[] };
export type PackageConfig = {
  manager: "brew" | "npm" | "uv";
  managerSha256: string;
  prefix?: string;
  useProcessPath?: true;
  package: string;
  source: string;
  git?: { commit: string; module: string; localOrigin?: string };
  install: string[];
  update: string[];
  check: string[];
  app?: { path: string; bundleId: string; launcher: string };
  cli: Entry[];
  skills: (Entry & { sourceId: string; leafId: string; private: boolean })[];
};

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const simple = /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/;
function requireValid(value: unknown): asserts value {
  if (!value) throw new Error("Invalid external package configuration.");
}
function keys(value: unknown, allowed: string[]) {
  requireValid(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)));
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value);
}
function exact(args: unknown, ...allowed: string[][]) {
  requireValid(allowed.some(row => JSON.stringify(args) === JSON.stringify(row)));
}

// The reviewed document chooses argv, never an interpreter, shell string or
// executable path. Restrict each transport to single-package operations.
export function validate(c: PackageConfig) {
  keys(c, ["manager", "prefix", "useProcessPath", "managerSha256", "package", "source", "git", "install", "update", "check", "app", "cli", "skills"]);
  if (c.useProcessPath !== undefined) requireValid(c.useProcessPath === true && c.prefix);
  if (c.prefix !== undefined) {
    requireValid(c.manager === "npm" && text(c.prefix) && path.isAbsolute(c.prefix) && path.resolve(c.prefix) === c.prefix);
  }
  const name = c.package;
  requireValid(text(name) && text(c.source) && text(c.managerSha256) && /^[a-f0-9]{64}$/.test(c.managerSha256));
  if (c.git !== undefined) {
    keys(c.git, ["commit", "module", "localOrigin"]);
    requireValid(c.manager === "uv" && !c.app && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) &&
      text(c.git.commit) && /^[a-f0-9]{40}$/.test(c.git.commit) &&
      text(c.git.module) && /^[a-zA-Z_]\w*$/.test(c.git.module));
    const local = c.git.localOrigin;
    requireValid(local === undefined || (text(local) && path.isAbsolute(local) && path.resolve(local) === local));
    // Only canonical, explicit repositories and named branches. No user-supplied uv options.
    requireValid(/^git\+(?:(?:https:\/\/|ssh:\/\/git@)[a-zA-Z0-9][\w.-]*|file:\/\/)(?:\/[\w.-]+)+\.git@[\w][\w./-]*$/.test(c.source)
      && !c.source.includes("..") && !c.source.includes("/./"));
    exact(c.install, []);
    exact(c.update, []);
    exact(c.check, ["tool", "list", "--show-paths"]);
  } else if (c.manager === "brew") {
    requireValid(simple.test(name) && c.source === name && c.app);
    keys(c.app, ["path", "bundleId", "launcher"]);
    requireValid(text(c.app.path) && path.isAbsolute(c.app.path) && c.app.path.endsWith(".app") && path.resolve(c.app.path) === c.app.path &&
      text(c.app.bundleId) && simple.test(c.app.bundleId) && text(c.app.launcher) &&
      /^Contents\/[A-Za-z0-9 ._+{}\/-]+$/.test(c.app.launcher) && !c.app.launcher.split("/").includes(".."));
    exact(c.install, ["install", "--cask", name]);
    exact(c.update, ["upgrade", "--cask", name]);
    exact(c.check, ["list", "--cask", "--versions"]);
  } else if (c.manager === "npm") {
    requireValid(!c.app && /^(?:@[a-z0-9][a-z0-9.-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) && c.source === name);
    exact(c.install, ["install", "-g", name], ["install", "-g", name + "@latest"]);
    exact(c.update, ["update", "-g", name], ["install", "-g", name + "@latest"]);
    exact(c.check, ["ls", "-g", "--depth=0", "--json", "--long"]);
  } else {
    requireValid(!c.app && c.manager === "uv" && simple.test(name) &&
      (c.source === name || /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/latest\/download\/[\w.-]+\.zip$/.test(c.source)));
    exact(c.install, ["tool", "install", c.source]);
    exact(c.update, ["tool", "upgrade", name]);
    exact(c.check, ["tool", "list", "--show-paths"]);
  }
  requireValid(Array.isArray(c.cli) && Array.isArray(c.skills) && c.cli.length && c.cli.length + c.skills.length <= 64);
  if (c.git) requireValid(c.cli.length === 1);
  for (const row of c.cli) keys(row, ["entry", "name", "roots"]);
  for (const row of c.skills) {
    keys(row, ["entry", "name", "roots", "sourceId", "leafId", "private"]);
    requireValid(text(row.sourceId) && text(row.leafId) && typeof row.private === "boolean");
  }
  const ids = new Set<string>();
  for (const row of [...c.cli, ...c.skills]) {
    const id = JSON.stringify(["leafId" in row, row.entry, row.name]);
    requireValid(text(row.entry) && text(row.name) && simple.test(row.name) && !ids.has(id) &&
      Array.isArray(row.roots) && row.roots.length && row.roots.length <= (c.prefix ? 128 : 32) &&
      row.roots.every((root: unknown) => text(root) && path.isAbsolute(root)));
    ids.add(id);
  }
}

export function processRoots() {
  return [...new Set(process.env.PATH?.split(path.delimiter).map(dir =>
    path.isAbsolute(dir) ? dir : path.format({ dir: process.cwd(), base: dir || "." })))];
}

export function launcherLookup(config: PackageConfig, entry: Entry) {
  const roots = config.useProcessPath ? processRoots() : entry.roots;
  // POSIX resolves symlinks before "..". path.join would erase both components.
  return candidates(roots.map(dir => path.format({ dir, base: entry.name })), true);
}

export async function reviewedConfig(id: string) {
  requireValid(simple.test(id));
  const file = path.join(await fs.realpath(os.homedir()), ".config/skill-flow/packages", id + ".json");
  const stat = await fs.lstat(file);
  requireValid(stat.isFile() && stat.nlink === 1 && stat.size <= 65536 && stat.uid === process.getuid?.() &&
    (stat.mode & 0o077) === 0 && await fs.realpath(file) === file);
  const raw = await fs.readFile(file, "utf8");
  const config: PackageConfig = JSON.parse(raw);
  validate(config);
  if (config.git) requireValid(config.package === id);
  else if (config.manager === "uv") {
    const canonical = config.package.toLowerCase().replace(/[._-]+/g, "-");
    await assertNoPackage(canonical, canonical !== id);
  }
  return { file, config, review: digest(raw) };
}

export function checks(c: PackageConfig) {
  return c.manager === "brew" ? [c.check, ["outdated", "--cask", "--quiet", c.package]] : [c.check];
}

export async function managerPath(c: PackageConfig) {
  const executable = await resolveTool(c.manager);
  const file = executable && await inspect(executable, true);
  if (!executable || !file || file.problem || file.sha256 !== c.managerSha256) {
    throw new Error("Manager missing or changed.");
  }
  return executable;
}

export class PackagePlanChanged extends Error {}

async function matchesNpmTarget(c: PackageConfig, prefix: string, before: Observation) {
  const instance = path.join(prefix, "lib/node_modules", c.package);
  if (await fs.realpath(instance) !== instance) return false;
  const pkg = JSON.parse(await fs.readFile(path.join(instance, "package.json"), "utf8"));
  if (pkg.name !== c.package || pkg.version !== before.owner.version) return false;
  const lookups = await Promise.all(c.cli.map(entry => launcherLookup(c, entry)));
  return lookups.every((lookup, index) =>
    lookup.selected?.realPath?.startsWith(instance + path.sep) && !lookup.selected.problem &&
    !lookup.shadowed.length && isDeepStrictEqual(lookup, before.cli[index]?.lookup));
}

export async function runManager(c: PackageConfig, executable: string, args: string[],
  write?: { action: string; before: Observation }) {
  if (await managerPath(c) !== executable) throw new Error("Manager changed.");
  const argv = c.prefix ? [...args, "--prefix", c.prefix] : args;
  if (c.prefix && write?.action === "update" &&
      !await matchesNpmTarget(c, c.prefix, write.before).catch(() => false)) {
    throw new PackagePlanChanged("npm installation or launcher changed. Preview again.");
  }
  const { stdout } = await promisify(execFile)(executable, argv, {
    shell: false, cwd: os.homedir(), timeout: write ? 120000 : 10000, maxBuffer: 4 * 1024 * 1024,
    env: { HOME: os.homedir(), CI: "1", PATH: [path.dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter),
      HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_UPGRADE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_ANALYTICS: "1",
      npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false" },
  });
  return stdout;
}
