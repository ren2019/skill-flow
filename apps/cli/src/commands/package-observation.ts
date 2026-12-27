import { execFile, type ExecFileException } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getStateRoot } from "@skill-flow/integration/utils/constants";
import { isPathInside } from "@skill-flow/integration/utils/fs";
import { StateStore } from "@skill-flow/storage/state-store";
import { candidates, inspect } from "./external-check.js";
import { checks, processRoots, runManager, type PackageConfig } from "./package-config.js";

type Receipt = {
  state: "installed" | "absent" | "unknown" | "failed";
  version: string | null;
  bins: Record<string, string>;
  outdated?: boolean;
};
const version = /^[a-zA-Z0-9][a-zA-Z0-9.+_,-]*$/;
async function receipt(c: PackageConfig, executable: string): Promise<Receipt> {
  const unknown: Receipt = { state: "unknown", version: null, bins: {} };
  const absent: Receipt = { ...unknown, state: "absent" };
  try {
    const raw = (await runManager(c, executable, c.check)).trim();
    if (c.manager === "brew") {
      const rows = raw ? raw.split("\n").map(s => s.split(/\s+/)) : [];
      if (rows.some(row => row.length < 2 || !row[0])) return unknown;
      const matches = rows.filter(row => row[0] === c.package);
      if (!matches.length) return absent;
      const installed = matches[0]?.[1];
      if (matches.length !== 1 || matches[0]?.length !== 2 || !installed || !version.test(installed)) return unknown;
      const item: Receipt = { state: "installed", version: installed, bins: {} };
      try {
        const outdated = (await runManager(c, executable, checks(c)[1]!)).trim();
        if (!outdated || outdated === c.package) item.outdated = !!outdated;
      } catch (error) {
        // A named Brew outdated query exits 1 for an outdated cask. Other failures leave it unverified.
        const e = error as ExecFileException & { stdout?: string; stderr?: string };
        if (error instanceof Error && e.code === 1 && e.killed === false && e.signal === null &&
            e.stderr === "" && (e.stdout === c.package || e.stdout === c.package + "\n" ||
              e.stdout === c.package + "\r\n")) {
          item.outdated = true;
        }
      }
      return item;
    }
    const bins: Record<string, string> = Object.create(null);
    if (c.manager === "npm") {
      const data = JSON.parse(raw);
      if (!data?.dependencies || typeof data.dependencies !== "object" || Array.isArray(data.dependencies)) return unknown;
      if (!Object.hasOwn(data.dependencies, c.package)) return absent;
      const pkg = data.dependencies[c.package];
      if (typeof pkg?.version !== "string" || !version.test(pkg.version) || pkg.invalid || pkg.missing) return unknown;
      if (c.prefix && (pkg.path !== path.join(c.prefix, "lib/node_modules", c.package) ||
          await fs.realpath(pkg.path) !== pkg.path || pkg.link || pkg.name !== c.package)) return unknown;
      if (typeof pkg.path === "string" && path.isAbsolute(pkg.path)) {
        for (const { name } of c.cli) {
          const file = pkg.bin?.[name];
          if (typeof file !== "string") continue;
          const real = await fs.realpath(path.resolve(pkg.path, file)).catch(() => null);
          if (real && isPathInside(await fs.realpath(pkg.path), real)) bins[name] = real;
        }
      }
      return { state: "installed", version: pkg.version, bins };
    }
    let installed: string | undefined;
    let active = false;
    for (const line of raw.split("\n").filter(Boolean)) {
      const header = /^(\S+) v(\S+)(?: \(.+\))?$/.exec(line);
      const bin = /^\s*- (\S+) \((\/.+)\)$/.exec(line);
      if (header) {
        active = header[1] === c.package;
        if (active) installed = header[2];
      } else if (bin) {
        if (active) bins[bin[1]!] = await fs.realpath(bin[2]!).catch(() => "");
      } else return unknown;
    }
    return installed ? { state: "installed", version: installed, bins } : absent;
  } catch { return { ...unknown, state: "failed" }; }
}

async function appStatus(app: NonNullable<PackageConfig["app"]>, running?: string) {
  const missing = { path: app.path, identity: "missing", disk: null, running: running ?? null,
    restartPending: false, launcher: null, plist: null };
  try {
    const stat = await fs.lstat(app.path).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (!stat) return missing;
    const unknown = { ...missing, identity: "unknown" };
    if (!stat.isDirectory() || await fs.realpath(app.path) !== app.path) return unknown;
    const file = path.join(app.path, "Contents/Info.plist");
    if (await fs.realpath(file) !== file || !(await fs.stat(file)).isFile()) return unknown;
    const { stdout } = await promisify(execFile)("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", file],
      { timeout: 3000, maxBuffer: 1024 * 1024 });
    const metadata = JSON.parse(stdout);
    const disk = metadata.CFBundleShortVersionString;
    if (metadata.CFBundleIdentifier !== app.bundleId) return { ...unknown, identity: "mismatch" };
    if (typeof disk !== "string" || !version.test(disk)) return unknown;
    const target = path.join(app.path, app.launcher.replaceAll("{version}", disk));
    const launcher = await inspect(target, true);
    return { ...missing, identity: "bundle-id-match", disk, restartPending: !!running && disk !== running,
      launcher: launcher?.realPath === target && !launcher.problem ? launcher : null,
      plist: (await fs.stat(file)).mtimeMs };
  } catch { return { ...missing, identity: "unknown" }; }
}

async function skillStatus(c: PackageConfig) {
  if (!c.skills.length) return [];
  const state = await new StateStore(getStateRoot()).readStateReadonly().catch(() => undefined);
  return Promise.all(c.skills.map(async row => {
    const { entry, name, sourceId, leafId } = row;
    const leaf = state?.lockFile.leafInventory.find(x => x.id === leafId && x.sourceId === sourceId && x.valid);
    const source = state?.manifest.sources.find(x => x.id === sourceId);
    const lookup = await candidates(row.roots.map(root => path.join(root, name, "SKILL.md")), false);
    const file = lookup.selected;
    const origin = leaf && source ? await inspect(path.join(leaf.absolutePath, "SKILL.md"), false) : null;
    const projection = state?.lockFile.projections.find(p => p.status === "active" && p.sourceId === sourceId &&
      p.leafId === leafId && p.target === entry && p.targetPath === path.dirname(file?.path ?? ""));
    const linked = !!origin?.sha256 && !origin.problem && !file?.problem &&
      (file?.realPath === origin.realPath || (!!projection && file?.sha256 === origin.sha256));
    return { entry, name, sourceId, leafId, ...(c.git && { origin }), private: row.private, lookup, sourceDigest: origin?.sha256 ?? null,
      insideApp: !!c.app && [file, origin].some(item => item?.realPath && isPathInside(c.app!.path, item.realPath)),
      status: !row.private && (!file || file.problem === "missing-document") ? "guidance" :
        file?.problem ? "failed" : !linked || lookup.shadowed.length ? "unknown" : "linked",
      invocation: "unverified" };
  }));
}

export async function observe(c: PackageConfig, executable: string, running?: string) {
  const owner = await receipt(c, executable);
  const app = c.app ? await appStatus(c.app, running) : null;
  const cli = await Promise.all(c.cli.map(async ({ name, entry, roots }) => {
    const lookup = await candidates((c.useProcessPath ? processRoots() : roots).map(root => path.join(root, name)), true);
    const file = lookup.selected;
    const expected = app ? app.launcher?.realPath : owner.bins[name];
    const matched = expected && file?.realPath === expected && owner.state === "installed";
    return { name, entry, lookup, status: file?.problem ? "failed" : !file ? "guidance" :
      !matched || lookup.shadowed.length ? "unknown" : "located", version: null, invocation: "unverified" };
  }));
  return { owner, app, cli, skills: await skillStatus(c) };
}

export type Observation = Awaited<ReturnType<typeof observe>>;
