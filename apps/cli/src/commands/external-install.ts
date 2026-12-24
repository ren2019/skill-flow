import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export const providers = {
  "agent-reach": { bin: "agent-reach", source: "Panniantong/Agent-Reach", skills: ["agent-reach"] },
  lark: { bin: "lark-cli", source: "larksuite/cli", skills: ["lark-shared"] },
  playwright: { bin: "playwright-cli", source: "microsoft/playwright-cli", skills: ["playwright-cli"] },
  gws: { bin: "gws", source: "googleworkspace/cli", skills: ["gws-drive", "gws-gmail", "gws-calendar"] },
} as const;

export type Provider = keyof typeof providers;

export function providerId(name: string): Provider {
  if (!Object.hasOwn(providers, name)) throw new Error("Choose agent-reach, lark, playwright or gws.");
  return name as Provider;
}

export function selectedSkills(id: Provider, requested: string[]): string[] {
  const allowed: readonly string[] = providers[id].skills;
  if (id === "gws" && !requested.length) throw new Error("Select at least one --skill for gws.");
  if (requested.some(name => !allowed.includes(name))) throw new Error("Unsupported Skill selection.");
  return requested.length ? [...new Set(requested)] : [...allowed];
}

type InstallOptions = { part: string; scope: string; project?: string; skill: string[] };

function recipe(id: Provider, options: InstallOptions): string[] {
  if (options.part === "program") {
    if (options.skill.length) throw new Error("--skill applies only to Skill distribution.");
    switch (id) {
      case "agent-reach": return ["uv", "tool", "install", "https://github.com/Panniantong/Agent-Reach/releases/latest/download/agent-reach.zip"];
      case "lark": return ["npx", "--yes", "@larksuite/cli@latest", "install"];
      case "playwright": return ["npm", "install", "-g", "@playwright/cli@latest"];
      case "gws": return ["npm", "install", "-g", "@googleworkspace/cli"];
    }
  }
  if (options.part !== "skills") throw new Error("Choose --part program or skills.");
  if (id !== "gws" && options.skill.length) throw new Error("--skill selection is only supported for gws.");
  switch (id) {
    case "agent-reach": return ["agent-reach", "setup"];
    case "lark": return ["skills", "add", "larksuite/cli", "-y", "-g"];
    case "playwright": return ["playwright-cli", "install", "--skills", ...(options.scope === "global" ? ["--global"] : [])];
    case "gws": return ["skills", "add", "https://github.com/googleworkspace/cli", "--skill", ...selectedSkills(id, options.skill), "-y", "-g"];
  }
}

// Never resolve an installer from a checkout, a source manifest or the caller's PATH.
export const toolDirs = () => [...new Set([
  path.join(os.homedir(), ".local/bin"), path.dirname(process.execPath),
  "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
])];

export async function resolveTool(name: string) {
  for (const dir of toolDirs()) {
    const candidate = path.join(dir, name);
    try {
      const real = await fs.realpath(candidate);
      if (!(await fs.stat(real)).isFile()) continue;
      await fs.access(real, constants.X_OK);
      return real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return null;
}

// Recheck at execution too. A missing document after adoption must never
// silently route an existing package to a built-in provider.
export async function assertNoPackage(id: string, includeDocument = true) {
  const home = os.homedir();
  const paths = [path.join(home, ".local/state/skill-flow/git-packages", id, "installed.json")];
  if (includeDocument) paths.push(path.join(home, ".config/skill-flow/packages", id + ".json"));
  for (const file of paths) {
    try { await fs.lstat(file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw e; }
    throw Error("Review the external package configuration before using a built-in recipe.");
  }
}

export async function planInstall(id: Provider, options: InstallOptions) {
  await assertNoPackage(id);
  const project = options.scope === "project";
  if (project && (id !== "playwright" || options.part !== "skills" || !options.project)) {
    throw new Error("Project scope requires playwright --part skills --project <directory>.");
  }
  if (!project && (options.scope !== "global" || options.project !== undefined)) {
    throw new Error("Choose global scope without --project or an explicit Playwright project.");
  }
  const cwd = await fs.realpath(project ? options.project! : os.homedir());
  if (!(await fs.stat(cwd)).isDirectory()) throw new Error("Expected a directory.");
  const [tool, ...args] = recipe(id, options);
  const executable = await resolveTool(tool!);
  const plan = {
    provider: id, source: providers[id].source, ownership: "external", part: options.part,
    scope: options.scope, cwd, tool, executable, args,
    impact: options.part === "program" ? "External program installation. Package manager may download dependencies."
      : id === "agent-reach" ? "Enables default channels and distributes the bundled Skill."
      : id === "lark" ? "Distributes the Lark Skill collection to user targets."
      : "Distributes Skills via the external tool.",
  };
  const confirmation = executable
    ? createHash("sha256").update(JSON.stringify(plan)).update(await fs.readFile(executable)).digest("hex")
    : null;
  return { ...plan, confirmation };
}

export async function runInstall(plan: Awaited<ReturnType<typeof planInstall>>) {
  await assertNoPackage(plan.provider);
  if (!plan.executable) throw new Error("Required installer unavailable.");
  const { stdout } = await promisify(execFile)(plan.executable, plan.args, {
    shell: false, timeout: 120_000, maxBuffer: 2 * 1024 * 1024, cwd: plan.cwd,
    env: { HOME: os.homedir(), PATH: toolDirs().join(path.delimiter), CI: "1" },
  });
  // Agent Reach 1.6 reports application errors via JSON even on a clean process exit.
  if (plan.tool === "agent-reach" && JSON.parse(stdout)?.ok !== true) throw new Error("Setup failed.");
}
