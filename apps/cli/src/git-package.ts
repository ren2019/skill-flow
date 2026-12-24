import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import type { PackageConfig } from "./commands/package-config.js";
import type { Observation } from "./commands/package-observation.js";

type Input = {
  config: PackageConfig;
  file: string;
  review: string;
  executable: string;
  before: Observation;
  action: string;
};
type Preview = {
  adopted: boolean;
  current: boolean;
  expected: string;
  target: string;
  tree: string;
  commits: string[];
  changes: string;
  generation: string;
  build: string[];
};
type Result = { status: "updated" | "adopted" | "rolled-back" | "failed" | "recovery-required"; backup?: string };

export class GitPackageError extends Error {}

async function pythonPath() {
  for (const file of ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"]) {
    if (await fs.stat(file).catch(() => null)) return file;
  }
  throw new GitPackageError("Python 3.11 or later required.");
}

// The helper owns the lock from revalidation through verified swap or rollback.
// Keep the reviewed input on stdin and never inherit caller Git, Python or uv settings.
async function transaction<T>(input: Input, approval?: Preview): Promise<T> {
  const { owner, cli, skills } = input.before;
  if (!input.config.git || owner.state !== "installed" || cli.some(x => x.status !== "located") ||
      skills.some(x => x.status !== "linked") || !["adopt", "check", "update"].includes(input.action)) {
    throw new GitPackageError("Requires an installed uv tool and verified entries. Use adopt, check or update.");
  }
  const helper = fileURLToPath(new URL("./git-package.py", import.meta.url));
  const python = await pythonPath();
  return new Promise<T>((resolve, reject) => {
    const child = execFile(python, ["-I", "-B", helper], {
      cwd: os.homedir(), maxBuffer: 4 * 1024 * 1024,
      env: { HOME: os.homedir(), PATH: "/usr/bin:/bin", SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK },
    }, (error, stdout) => {
      try {
        if (error) throw error;
        const response = JSON.parse(stdout);
        if (response.error) return reject(new GitPackageError(response.error));
        resolve(response);
      } catch {
        reject(new GitPackageError("Check Python 3.11+, Git, local registration and transaction state."));
      }
    });
    child.stdin!.on("error", () => {}).end(JSON.stringify({ ...input, approval }));
  });
}

export async function inspectGit(input: Input) {
  const git = await transaction<Preview>(input);
  const reason = input.action === "adopt" ? git.adopted ? "already-registered" : "ready" :
    !git.adopted ? "adoption-required" : git.current ? "already-current" :
      input.action === "check" ? "update-available" : "ready";
  const impact = input.action === "adopt" ? "Record verified installation and Skill fingerprints only." :
    input.action === "check" ? "Compare installed commit with the configured Git branch." :
    "Build with offline uv (build hooks may execute), verify, swap and retain the old environment. Keep client Skills.";
  return { git, reason, impact };
}

export async function applyGit(input: Input, git: Preview) {
  const result = await transaction<Result>(input, git);
  return { data: { ...result, source: input.config.source, review: input.review, git },
    code: result.status === "updated" || result.status === "adopted" ? 0 as const : 1 as const };
}
