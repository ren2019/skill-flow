import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Command } from "commander";
import { getTargetWriteRootCandidates } from "@skill-flow/integration/utils/constants";
import { isPathInside } from "@skill-flow/integration/utils/fs";
import { releaseCheck } from "./ego-release.js";
import { collectOption } from "../io/guardrails.js";
import { emitFailure, emitJsonSuccess } from "../io/output.js";
import { candidates, inspect } from "./external-check.js";
import { resolveTool, toolDirs } from "./external-install.js";

type Options = {
  latest?: boolean; app: string; binDir: string[]; agent: string; source?: string; previous?: string;
  bundledCli?: string; action: string; confirm?: string; json?: boolean;
};

const execute = promisify(execFile);
const guide = "https://github.com/citrolabs/ego-lite/blob/main/skills/ego-browser/references/install.md";

// Release pins must come from independently reviewed artifacts, never from
// the inspected bundle, a local package, PATH, or a command-line assertion.
// No vendor fingerprints have been verified for this build. Fail closed.
type EgoRelease = {
  plistSha256: string;
  executable: string;
  executableSha256: string;
  bundledCliSha256: string;
  standaloneCliSha256: readonly string[];
};
const verifiedReleases: readonly EgoRelease[] = [];

async function identifyApp(bundle: string, releases: readonly EgoRelease[]) {
  if (!releases.length || !bundle.toLowerCase().endsWith(".app")) return null;
  const plist = path.join(bundle, "Contents/Info.plist");
  try {
    const stat = await fs.lstat(plist);
    if (!stat.isFile() || stat.size > 1024 * 1024 || await fs.realpath(plist) !== plist) return null;
    const digest = createHash("sha256").update(await fs.readFile(plist)).digest("hex");
    const pin = releases.find(item => item.plistSha256 === digest);
    if (!pin) return null;
    const main = path.join(bundle, "Contents/MacOS", pin.executable);
    const binary = await inspect(main, true);
    if (!binary || binary.problem || binary.realPath !== main || binary.sha256 !== pin.executableSha256) return null;
    if (process.platform !== "darwin") return { pin, version: null };
    const result = await execute("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", "--", plist],
      { timeout: 3000, maxBuffer: 4096 });
    return { pin, version: result.stdout.trim() || null };
  } catch { return null; }
}

async function launcherVersion(file: string) {
  // Read only a package that actually declares this launcher.
  for (const parent of [path.dirname(file), path.dirname(path.dirname(file))]) {
    try {
      const manifest = path.join(parent, "package.json");
      const stat = await fs.stat(manifest);
      if (!stat.isFile() || stat.size > 1024 * 1024) continue;
      const pkg = JSON.parse(await fs.readFile(manifest, "utf8"));
      if (pkg.name !== "ego-browser") continue;
      const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["ego-browser"];
      if (typeof bin === "string" && path.resolve(parent, bin) === file && typeof pkg.version === "string") return pkg.version;
    } catch { /* Native launchers may not have a package manifest. */ }
  }
  return null;
}

async function statOrMissing(file: string) {
  try { return await fs.lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function snapshot(options: Options, releases: readonly EgoRelease[]) {
  const { agent } = options;
  if (agent !== "codex" && agent !== "claude-code") throw new Error("Select codex or claude-code.");
  const root = getTargetWriteRootCandidates(agent)[0];
  if (!root || !path.isAbsolute(root)) throw new Error("Agent has no configured absolute target.");
  const dirs = options.binDir.length ? options.binDir : (process.env.PATH ?? "").split(path.delimiter);
  if (dirs.some(dir => !path.isAbsolute(dir))) throw new Error("Use absolute PATH entries.");
  const appPath = path.resolve(options.app);
  const exists = !!(await statOrMissing(appPath))?.isDirectory();
  const bundle = exists ? await fs.realpath(appPath) : appPath;
  const identity = exists ? await identifyApp(bundle, releases) : null;
  const version = identity?.version ?? null;
  const lookups = await candidates(dirs.map(dir => path.join(dir, "ego-browser")), true);
  const selected = lookups.selected;
  const launcher = path.join(bundle, "Contents/MacOS/ego-browser");
  const ownsLauncher = (file: typeof selected) => !!identity && !!file && !file.problem &&
    file.realPath === launcher && file.sha256 === identity.pin.bundledCliSha256;
  const bundled = ownsLauncher(selected);
  const standalone = !!identity && !!selected?.realPath && !selected.problem && !!selected.sha256 &&
    !selected.realPath.split(path.sep).some(part => part.toLowerCase().endsWith(".app")) &&
    identity.pin.standaloneCliSha256.includes(selected.sha256);
  const cliVersion = standalone && selected?.realPath ? await launcherVersion(selected.realPath) : null;
  const localBin = path.join(os.homedir(), ".local/bin/ego-browser");
  const bundledTool = options.bundledCli ? await inspect(path.resolve(options.bundledCli), true) : null;
  if (options.bundledCli && !ownsLauncher(bundledTool)) {
    throw new Error("Unverified Ego Lite App or bundled launcher.");
  }
  const source = options.source ? await fs.realpath(options.source) : null;
  const name = source ? path.basename(source) : "ego-browser";
  if (name !== "ego-browser" && name !== "ego-browser-use") throw new Error("Unsupported Ego Skill directory.");
  const target = path.join(root, name);
  const targetStat = await statOrMissing(target);
  const linked = targetStat?.isSymbolicLink() ? await fs.realpath(target).catch(() => null) : null;
  const redirected = await statOrMissing(root);
  const targetRoot = redirected ? await fs.realpath(root) : null;
  const document = source ? await inspect(path.join(source, "SKILL.md"), false) : null;
  const installed = await inspect(path.join(target, "SKILL.md"), false);
  return {
    app: { path: bundle, exists, version, guide: identity ? guide : null,
      identity: identity ? "verified" : exists ? "unverified" : "missing" },
    cli: { ...lookups, bundled, verified: bundled || standalone, version: cliVersion,
      versionBasis: cliVersion ? "package" : "unverified",
      conflict: lookups.shadowed.length > 0, bundledTool, localBin, dirs },
    skill: { agent, source, document, target, targetRoot, linked, installed, occupied: !!targetStat,
      bundled: !!identity && [document, installed].some(item => item?.realPath && isPathInside(bundle, item.realPath)),
      difference: !document?.sha256 || !installed?.sha256 ? "unverified" :
        document.sha256 === installed.sha256 ? "same" : "different" },
    invocation: "unverified",
  };
}

async function plan(options: Options, releases: readonly EgoRelease[]) {
  const before = await snapshot(options, releases);
  const { app, cli, skill } = before;
  const action = options.action;
  if (action !== "check" && app.identity !== "verified") {
    throw new Error("Ego Lite identity unverified. Maintenance disabled.");
  }
  if (action !== "check" && action !== "repair-path" && (!cli.verified || cli.conflict)) {
    throw new Error("Ego CLI ownership unverified or shadowed. Maintenance disabled.");
  }
  if (action === "update-skill" || action === "distribute") {
    if (skill.source?.split(path.sep).some(part => part.toLowerCase().endsWith(".app")) &&
        !isPathInside(app.path, skill.source)) throw new Error("Foreign App Skill source.");
    if (skill.targetRoot && skill.targetRoot !== path.dirname(skill.target)) throw new Error("Redirected Agent root.");
    if (skill.source && isPathInside(skill.source, skill.target)) throw new Error("Recursive distribution.");
  }
  let effect: string;
  let writable = false;
  switch (action) {
    case "check": effect = "Read local files only."; break;
    case "upgrade-app":
      effect = "Follow the vendor guide to update the App and finish onboarding. Recheck the bundled components.";
      break;
    case "upgrade-cli":
      if (cli.bundled) {
        effect = "Use the App upgrade guide. No separate CLI installation.";
        break;
      }
      if (!cli.selected?.realPath || cli.selected.problem || cli.conflict ||
          cli.selected.realPath !== await resolveTool("ego-browser")) {
        throw new Error("Resolve missing, untrusted or shadowed CLI first. Follow the App onboarding guide.");
      }
      effect = "Run the selected ego-browser upgrade. The vendor may update the App and its Skills.";
      writable = true;
      break;
    case "repair-path":
      if (!cli.bundledTool || !cli.dirs.includes(path.dirname(cli.localBin))) {
        throw new Error("Provide --bundled-cli and include ~/.local/bin in the client PATH first.");
      }
      if (cli.selected?.realPath === cli.bundledTool.realPath) {
        effect = "Bundled launcher already selected.";
        break;
      }
      if (await statOrMissing(cli.localBin) || (cli.selected &&
        cli.dirs.indexOf(path.dirname(cli.localBin)) >= cli.dirs.indexOf(path.dirname(cli.selected.path)))) {
        throw new Error("Occupied or shadowed launcher. Move ~/.local/bin ahead of competing entries manually.");
      }
      effect = "Create the missing ~/.local/bin/ego-browser link only. No shell profile changes.";
      writable = true;
      break;
    case "distribute":
    case "update-skill":
      if (!skill.source || !skill.document?.sha256 || skill.document.problem ||
          !skill.document.realPath || !isPathInside(skill.source, skill.document.realPath)) {
        throw new Error("Choose a reviewed local Ego Skill directory with a valid SKILL.md.");
      }
      if (skill.linked === skill.source || (skill.difference === "same" && !skill.installed?.problem)) {
        effect = "Skill already present. No duplicate distribution.";
        break;
      }
      if (skill.installed?.realPath && isPathInside(app.path, skill.installed.realPath)) {
        throw new Error("Update this bundled Skill through the App.");
      }
      if (action === "distribute" ? skill.occupied :
        !skill.linked || !options.previous || skill.linked !== await fs.realpath(options.previous)) {
        throw new Error("Refusing to overwrite a foreign target. For updates specify the existing link's --previous source.");
      }
      effect = "Link only the selected Agent to the reviewed Skill source. Leave all source files intact.";
      writable = true;
      break;
    default: throw new Error("Unknown Ego action.");
  }
  const confirmation = writable ? createHash("sha256").update(JSON.stringify({ action, before, effect })).digest("hex") : null;
  return { action, before, effect, confirmation };
}

async function apply(options: Options, preview: Awaited<ReturnType<typeof plan>>, releases: readonly EgoRelease[]) {
  const { cli, skill } = preview.before;
  if (preview.action === "upgrade-cli") {
    await execute(cli.selected!.realPath!, ["upgrade"], {
      env: { HOME: os.homedir(), PATH: toolDirs().join(path.delimiter), CI: "1" },
      cwd: os.homedir(), timeout: 120000, shell: false,
    });
  } else {
    const repair = preview.action === "repair-path";
    const target = repair ? cli.localBin : skill.target;
    const source = repair ? cli.bundledTool!.realPath! : skill.source!;
    const parent = path.dirname(target);
    let ancestor = parent;
    while (!(await statOrMissing(ancestor))) ancestor = path.dirname(ancestor);
    if (await fs.realpath(ancestor) !== ancestor) throw new Error("Redirected target root.");
    await fs.mkdir(parent, { recursive: true });
    if (await fs.realpath(parent) !== parent) throw new Error("Redirected target root.");
    if (preview.action === "update-skill") {
      const temporary = target + "." + randomUUID();
      await fs.symlink(source, temporary);
      try {
        if (!(await fs.lstat(target)).isSymbolicLink() || await fs.realpath(target) !== skill.linked) {
          throw new Error("Skill link changed after preview.");
        }
        await fs.rename(temporary, target);
      } finally { await fs.unlink(temporary).catch(() => undefined); }
    } else await fs.symlink(source, target);
  }
  const after = await snapshot(options, releases);
  if (!after.cli.verified) throw new Error("CLI ownership unverified after operation. Review the result.");
  if (preview.action === "repair-path" && after.cli.selected?.realPath !== cli.bundledTool?.realPath) throw new Error("Launcher still shadowed.");
  if (preview.action.endsWith("skill") || preview.action === "distribute") {
    if (after.skill.linked !== skill.source || after.skill.installed?.sha256 !== skill.document?.sha256) throw new Error("Skill verification failed.");
  }
  return after;
}

export function registerEgo(external: Command, releases: readonly EgoRelease[] = verifiedReleases) {
  external.command("ego")
    .description("Inspect Ego Lite. Maintenance requires verified App and CLI release fingerprints")
    .option("--latest", "Compare against the official public macOS changelog (network)")
    .option("--app <bundle>", "macOS App", "/Applications/ego lite.app")
    .option("--agent <agent>", "codex or claude-code", "codex")
    .option("--bin-dir <directory>", "Client PATH directory in priority order", collectOption, [])
    .option("--bundled-cli <path>", "App-provided executable")
    .option("--source <directory>", "Reviewed local Ego Skill directory")
    .option("--previous <directory>", "Expected previous Skill link")
    .option("--action <name>", "check, upgrade-app, upgrade-cli, repair-path, distribute or update-skill", "check")
    .option("--confirm <digest>", "Run the reviewed action")
    .option("--json", "Print JSON")
    .action(async (options: Options) => {
      const command = "external ego";
      const json = options.json;
      try {
        const preview = await plan(options, releases);
        if (options.confirm !== undefined && (!preview.confirmation || options.confirm !== preview.confirmation)) {
          throw new Error("No matching executable plan. Review status and preview again.");
        }
        const after = options.confirm ? await apply(options, preview, releases) : null;
        const release = options.latest ? await releaseCheck((after ?? preview.before).app.version) : undefined;
        const data = { ...preview, after, release,
          upgradeVerified: preview.action === "upgrade-cli" && after
            ? (after.cli.version && preview.before.cli.version && after.cli.version !== preview.before.cli.version
              ? "version-changed" : "unverified") : null };
        if (json) emitJsonSuccess({ command, data, meta: { dryRun: !after } });
        else console.log(JSON.stringify(data, null, 2));
      } catch (error) {
        emitFailure({ command, json, errors: [{ code: "EGO_ACTION_FAILED",
          message: error instanceof Error && !("cmd" in error) ? error.message : "External operation failed. Recheck before retrying." }] });
      }
    });
}
