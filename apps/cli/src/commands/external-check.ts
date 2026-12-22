import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parseSkillFrontmatter, parseSkillFrontmatterScalar } from "@skill-flow/core-engine/services/skill-frontmatter";
import { providers, selectedSkills, type Provider } from "./external-install.js";

type CheckOptions = {
  entry: string;
  binDir: string[];
  skillRoot: string[];
  skill: string[];
  evidence?: string;
};

type Candidate = {
  path: string;
  realPath: string | null;
  sha256: string | null;
  version: string | null;
  problem: string | null;
};

function declaredVersion(text: string) {
  const header = parseSkillFrontmatter(text);
  if (!header) return null;
  const metadata = text.split(/\r?\n/).slice(1, header.bodyStartLine - 1).join("\n")
    .match(/^metadata:\s*\n((?:[ \t]+[^\n]*\n?)*)/m)?.[1];
  const nested = metadata?.match(/^  version:\s*(.+)$/m)?.[1];
  return header.data.version || (nested ? parseSkillFrontmatterScalar(nested) : null);
}

// Preserve lookup order and aliases. Do not silently skip unreadable or broken higher-priority entries.
export async function inspect(file: string, executable: boolean): Promise<Candidate | null> {
  const item: Candidate = { path: file, realPath: null, sha256: null, version: null, problem: null };
  let found = false;
  try {
    await fs.lstat(file);
    found = true;
    item.realPath = await fs.realpath(file);
    const stat = await fs.stat(item.realPath);
    if (!stat.isFile()) return { ...item, problem: "not-a-file" };
    if (executable) await fs.access(file, constants.X_OK);
    const hash = createHash("sha256");
    if (executable) {
      const handle = await fs.open(file, "r");
      for await (const chunk of handle.createReadStream()) hash.update(chunk);
    } else {
      if (stat.size > 2 * 1024 * 1024) return { ...item, problem: "oversize" };
      const text = await fs.readFile(file, "utf8");
      hash.update(text);
      const header = parseSkillFrontmatter(text);
      if (header?.data.name !== path.basename(path.dirname(file)) || !header?.data.description) item.problem = "invalid-skill";
      item.version = declaredVersion(text);
    }
    item.sha256 = hash.digest("hex");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !found) {
      if (executable) return null;
      const parent = await fs.lstat(path.dirname(file)).catch(() => null);
      if (!parent) return null;
      return { ...item, problem: parent.isSymbolicLink() ? "broken-link" : "missing-document" };
    }
    item.problem = code === "ENOENT" ? "broken-link" : "unreadable";
  }
  return item;
}

export async function candidates(files: string[], executable: boolean) {
  const entries: Candidate[] = [];
  for (const file of new Set(files)) {
    const item = await inspect(file, executable);
    if (item) entries.push(item);
  }
  const [selected, ...others] = entries;
  return {
    selected: selected ?? null,
    aliases: others.filter(x => x.realPath && x.realPath === selected?.realPath),
    shadowed: others.filter(x => !x.realPath || x.realPath !== selected?.realPath),
  };
}

// uv installs the console entry under <venv>/bin and distribution metadata under <venv>/lib.
// A launcher digest can survive a package upgrade, so cross-check it when metadata is available.
async function agentReachVersion(executable: string) {
  const lib = path.resolve(path.dirname(executable), "../lib");
  const versions = new Set<string>();
  for (const python of await fs.readdir(lib).catch(() => [])) {
    if (!/^python[0-9]+[.][0-9]+$/.test(python)) continue;
    const site = path.join(lib, python, "site-packages");
    for (const dist of await fs.readdir(site).catch(() => [])) {
      if (!/^agent_reach-.*[.]dist-info$/i.test(dist)) continue;
      const file = path.join(site, dist, "METADATA");
      const stat = await fs.stat(file).catch(() => null);
      if (!stat?.isFile() || stat.size > 1024 * 1024) continue;
      const text = await fs.readFile(file, "utf8").catch(() => "");
      const version = text.match(/^Version: (\S+)$/m)?.[1];
      if (version && /^Name: agent[-_]reach$/im.test(text)) versions.add(version);
    }
  }
  return versions.size === 1 ? [...versions][0] : undefined;
}

type Evidence = {
  provider: string;
  entry: string;
  observedAt: string;
  executable: string;
  cliSha256: string;
  cliVersion: string;
  skills: Record<string, {
    file: string;
    sha256: string;
    invocation?: "success" | "failed";
    // Digest of the vendor Skill shipped with this exact CLI, not the observed copy.
    bundledSha256?: string;
    requiredCommandsPresent?: boolean;
  }>;
  upstream?: "update-available" | "up-to-date";
};

async function readEvidence(file: string): Promise<Evidence> {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Expected a small JSON evidence file.");
  const record = JSON.parse(await fs.readFile(file, "utf8"));
  if (!record || typeof record !== "object" || typeof record.cliVersion !== "string" ||
      !record.cliVersion.trim() || typeof record.observedAt !== "string" ||
      !Number.isFinite(Date.parse(record.observedAt)) || !record.skills || typeof record.skills !== "object" ||
      Array.isArray(record.skills)) throw new Error("Invalid observation.");
  return record;
}

export async function checkExternal(provider: Provider, options: CheckOptions) {
  const { bin, source } = providers[provider];
  if (!options.entry.trim() || !options.binDir.length || !options.skillRoot.length ||
      [...options.binDir, ...options.skillRoot].some(dir => !path.isAbsolute(dir))) {
    throw new Error("Supply an entry and ordered absolute --bin-dir and --skill-root paths.");
  }
  const names = selectedSkills(provider, options.skill);
  const checkedAt = new Date();
  const evidence = options.evidence ? await readEvidence(options.evidence) : null;
  const installation = await candidates(options.binDir.map(dir => path.join(dir, bin)), true);
  const exe = installation.selected;
  const localVersion = provider === "agent-reach" && exe?.realPath && !exe.problem
    ? await agentReachVersion(exe.realPath) : undefined;
  const age = evidence ? checkedAt.getTime() - Date.parse(evidence.observedAt) : null;
  const evidenceProblem = !evidence ? "no-observation"
    : evidence.provider !== provider || evidence.entry !== options.entry ? "wrong-entry"
    : age! < 0 || age! > 86400000 ? "stale"
    : localVersion && evidence.cliVersion !== localVersion ? "package-version-changed"
    : !exe?.sha256 || evidence.executable !== exe.realPath || evidence.cliSha256 !== exe.sha256 ? "program-changed"
    : null;
  const current = evidenceProblem ? null : evidence;
  const cliVersion = localVersion ?? current?.cliVersion ?? null;
  const skills = [];
  for (const name of names) {
    const deployment = await candidates(options.skillRoot.map(dir => path.join(dir, name, "SKILL.md")), false);
    const file = deployment.selected;
    const recorded = current?.skills[name];
    const valid = !!file?.sha256 && !file.problem;
    const matched = valid && recorded && recorded.file === file.realPath && recorded.sha256 === file.sha256;
    const invocation = matched && (recorded.invocation === "success" || recorded.invocation === "failed")
      ? recorded.invocation : "unverified";
    const comparison = cliVersion && valid && file.version
      ? (cliVersion === file.version ? "same" : "different") : "unverified";
    const compatibility = !matched ? "unverified"
      : recorded.requiredCommandsPresent === false ? "incompatible"
      : recorded.requiredCommandsPresent === true && recorded.bundledSha256 === file.sha256
        ? "compatible" : "unverified";
    const reason = file?.problem ?? (!file ? "missing-skill" : evidenceProblem ??
      (!recorded ? "no-skill-observation" : !matched ? "skill-changed" : null));
    skills.push({
      name, deployment, comparison, compatibility,
      compatibilityBasis: reason ?? (compatibility === "unverified" ? "insufficient-vendor-evidence" :
        compatibility === "compatible" ? "bundled-digest-and-commands" : "missing-command"),
      effective: { invocation, reason: reason ?? (invocation === "unverified" ? "not-tested" : null) },
    });
  }
  const blocked = !exe || !!exe.problem || skills.some(s => !s.deployment.selected ||
    s.deployment.selected.problem || s.effective.invocation === "failed" || s.compatibility === "incompatible");
  const upstream = current?.upstream === "update-available" || current?.upstream === "up-to-date"
    ? current.upstream : "unverified";
  const partial = upstream === "unverified" || installation.shadowed.length > 0 || skills.some(s =>
    s.comparison !== "same" || s.compatibility === "unverified" || s.deployment.shadowed.length > 0 ||
    s.effective.invocation === "unverified");
  return {
    provider, entry: options.entry, checkedAt: checkedAt.toISOString(), source, ownership: "external",
    status: blocked ? "BLOCKED" : partial ? "PARTIAL" : "HEALTHY",
    observation: { observedAt: evidence?.observedAt ?? null, ageMs: age, problem: evidenceProblem },
    installation: { ...installation, bin, version: cliVersion, versionSource: localVersion ? "dist-info" : current ? "observation" : null }, upstream, skills,
    nextAction: blocked ? "Check the external owner and failed dependency. Do not deploy a managed copy."
      : partial ? "Review lookup order and collect missing evidence in this client." : null,
  };
}
