import { createHash } from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import type { StateStore } from "@skill-flow/storage/state-store";
import {
  discoverParent, gitRef, objectId, ObservationError, readPointer, remote, subtree, validPath,
  type Platform, type Remote,
} from "@skill-flow/integration/utils/fork-remote";

export const auditConfigLimit = 65536;

// Both desktop edits and audit reads must use the same trusted file and raw bytes.
// Only an absent default permits automatic discovery. Never read from a checkout.
export async function readAuditDocument(store: StateStore, sourceId: string, explicit?: string) {
  const dir = path.join(store.rootPath, "upstreams");
  const file = explicit ?? path.join(dir, createHash("sha256").update(sourceId).digest("hex") + ".json");
  const trusted = (stat: import("node:fs").Stats) =>
    !process.getuid || (stat.uid === process.getuid() && !(stat.mode & 0o022));
  let stat;
  try {
    if (explicit === undefined) {
      for (const parent of [store.rootPath, dir]) {
        const entry = await fs.lstat(parent);
        if (!entry.isDirectory() || !trusted(entry)) throw Error("unsafe-directory");
      }
    }
    stat = await fs.lstat(file);
  } catch (error) {
    if (explicit === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return { file, raw: null };
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1 || !trusted(stat) || stat.size > auditConfigLimit) throw Error("unsafe-config");
  const handle = await fs.open(file, "r");
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw Error("redirected-config");
    if (!trusted(opened) || opened.nlink !== 1 || opened.size > auditConfigLimit) throw Error("unsafe-config");
    const raw = await handle.readFile("utf8");
    if (Buffer.byteLength(raw) > auditConfigLimit) throw Error("oversized-config");
    return { file, raw };
  } finally {
    await handle.close();
  }
}

type Point = {
  name: string;
  remote: Remote;
  ref: string;
  baseline: string | null;
  path: string | null;
};

function record(value: unknown, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) throw Error("invalid-config");
  return value as Record<string, unknown>;
}

function parsePoint(input: unknown, named = false): Point {
  const row = record(input, ["url", "ref", "baseline", "platform", ...(named ? ["name", "path"] : [])]);
  const { url, ref, baseline, platform, path } = row;
  const name = named ? row.name : "upstream";
  if (typeof url !== "string" || typeof ref !== "string" || (platform !== undefined && typeof platform !== "string") ||
      typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
      (baseline !== undefined && (typeof baseline !== "string" || !objectId.test(baseline))) ||
      (path !== undefined && (typeof path !== "string" || !validPath(path)))) throw Error("invalid-point");
  return { name, remote: remote(url, platform as Platform | undefined), ref: gitRef(ref),
    baseline: baseline ?? null, path: path ?? null };
}

export function parseConfig(input: unknown, sourceId: string, locator: string) {
  const row = record(input, ["sourceId", "locator", "platform", "upstream", "parentBaseline", "comparisons"]);
  if (row.sourceId !== sourceId || row.locator !== locator ||
      (row.upstream !== undefined && row.parentBaseline !== undefined)) throw Error("config-mismatch");
  if (row.platform !== undefined && typeof row.platform !== "string") throw Error("invalid-platform");
  const list = row.comparisons === undefined ? [] : row.comparisons;
  if (!Array.isArray(list) || list.length > 16) throw Error("invalid-comparisons");
  const comparisons = list.map(item => parsePoint(item, true));
  if (new Set(["upstream", ...comparisons.map(item => item.name)]).size !== comparisons.length + 1) {
    throw Error("duplicate-name");
  }
  return {
    platform: row.platform as Platform | undefined,
    explicit: row.upstream === undefined ? null : parsePoint(row.upstream),
    expected: row.parentBaseline === undefined ? null : parsePoint(row.parentBaseline),
    comparisons,
  };
}

function reason(error: unknown): string {
  return error instanceof ObservationError ? error.message : "remote-unavailable";
}

async function observe(point: Point) {
  const { name, ref, baseline, path } = point;
  const ids = { name, url: point.remote.url, ref, path, baseline };
  let current: string | null = null;
  let currentTree: string | null = null;
  let baselineTree: string | null = null;
  try {
    current = await readPointer(point.remote, ref);
    if (path) currentTree = await subtree(point.remote, current, path);
    if (!baseline) throw new ObservationError("baseline-unknown");
    if (path) baselineTree = current === baseline ? currentTree : await subtree(point.remote, baseline, path);
    const changed = path ? currentTree !== baselineTree : current !== baseline;
    return { ...ids, current, currentTree, baselineTree, change: changed ? "changed" : "unchanged", reason: null };
  } catch (error) {
    return { ...ids, current, currentTree, baselineTree, change: "unknown", reason: reason(error) };
  }
}

async function relation(source: Remote, config: ReturnType<typeof parseConfig>) {
  if (config.explicit) {
    const target = config.explicit.remote;
    if (target.url === source.url || (source.api && target.api === source.api)) throw Error("self-upstream");
    return { kind: "explicit", point: config.explicit, reason: null };
  }
  try {
    const found = await discoverParent(source);
    const expected = config.expected;
    if (!found && !expected) return { kind: "none", point: null, reason: null };
    if (!found) throw new ObservationError("parent-missing");
    const matches = found.remote.url === expected?.remote.url && found.ref === expected.ref;
    const point = { ...found, name: "upstream", path: null, baseline: matches ? expected.baseline : null };
    return { kind: "native", point, reason: expected && !matches ? "parent-changed" : null };
  } catch (error) {
    return { kind: "unknown", point: null, reason: reason(error) };
  }
}

// No initialization, checkout, mutation lock, implicit baseline capture or update plan.
export async function auditFork(store: StateStore, sourceId: string, input?: unknown) {
  const state = await store.readStateReadonly();
  const source = state?.manifest.sources.find(item => item.id === sourceId);
  const lock = state?.lockFile.sources[sourceId];
  if (!state || !source || !lock || lock.sourceId !== sourceId) throw Error("unknown-source");
  const config = parseConfig(input === undefined ? { sourceId, locator: source.locator } : input, sourceId, source.locator);
  const git = source.kind === "git" && source.ownership !== "external" && lock.ownership !== "external";
  const locator = /^[\w.-]+\/[\w.-]+$/.test(source.locator) ? "https://github.com/" + source.locator : source.locator;
  const repo = git && !locator.startsWith("/") && !locator.startsWith("file://") ? remote(locator, config.platform) : null;
  if (!repo && input !== undefined) throw Error("requires-git");
  const revision = lock.revision;
  const subscription = {
    sourceId, kind: source.kind, url: repo?.url ?? null,
    ref: lock.originBranch ?? ("ref" in revision ? revision.ref : null) ?? null,
    installed: "commit" in revision ? revision.commit ?? null : null,
    version: lock.resolvedVersion ?? null, versionMode: lock.versionMode ?? null,
    pinnedInList: state.preferences.pinnedSourceIds.includes(sourceId),
  };
  const result = repo ? await relation(repo, config) : { kind: "not-applicable", point: null, reason: null };
  const upstream = result.point ? await observe(result.point) : null;
  const comparisons = await Promise.all(config.comparisons.map(observe));
  const incomplete = !!result.reason || !!upstream?.reason || comparisons.some(item => item.reason !== null);
  const changes = [...(upstream ? [upstream] : []), ...comparisons].map(point => point.change);
  const verdict = incomplete
    ? (changes.some(change => change !== "unknown") ? "partial" : "unavailable")
    : (changes.includes("changed") ? "changed" : "unchanged");
  return { verdict, subscription, relationship: result.kind, reason: result.reason, upstream, comparisons, incomplete };
}
