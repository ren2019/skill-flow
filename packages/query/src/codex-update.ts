import { claudeCopy, invocationDoc, privateRecord } from "./invocation.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DeploymentAction, LeafRecord, UpdateCheckResult, Result } from "@skill-flow/domain/types";
import type { StateStore } from "@skill-flow/storage/state-store";
import type { SourceUpdateCheckService, SourceUpdateCheckOptions } from "@skill-flow/core-engine/services/source-update-check-service";
import { hashDirectory, isPathInside } from "@skill-flow/integration/utils/fs";
import { fail, ok } from "@skill-flow/integration/utils/result";
import { prepare, read, replace } from "./codex-policy.js";
import { policyDocument, interfaceField, interfaceKeys } from "./codex-yaml.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const config = "agents/openai.yaml";
const fingerprint = (dir: string) => hashDirectory(dir, { symlinkPolicy: "preserve-safe" });

export type Replay = {
  harness?: "claude-code"; sourceId: string; leafId: string; target: string; mode: string; fields: string[];
  beforeHash: string; incomingHash: string; intentHash: string; output: string | null;
};
export type PolicyUpdateCheck = UpdateCheckResult & {
  codexReplay?: { confirmation: string; items: Omit<Replay, "output">[] };
};

async function readIncoming(leaf: LeafRecord, root: string) {
  const real = await fs.realpath(leaf.absolutePath);
  const checkout = await fs.realpath(root);
  if (real !== checkout && !isPathInside(checkout, real)) throw new Error("Unsafe incoming Skill path.");
  const agents = path.join(real, "agents");
  const info = await fs.lstat(agents).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (info && !info.isDirectory()) throw new Error("Unsafe incoming agents directory.");
  return { markdown: await read(path.join(real,"SKILL.md")), text: await read(path.join(real, config)), hash: await fingerprint(real) };
}

export async function checkWithPolicies(
  store: StateStore, service: SourceUpdateCheckService, options: SourceUpdateCheckOptions,
  replays: Replay[] = [],
): Promise<Result<PolicyUpdateCheck>> {
  const dir = path.join(store.rootPath, "codex-policies");
  try {
    const files: string[] = await fs.readdir(dir).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const claudeDir = path.dirname(await privateRecord(store, "claude-policies", ""));
    const claude = await fs.readdir(claudeDir).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [] as string[];
    });
    if (!files.length && !claude.length) return service.check(options);
    if (files.length && (await fs.lstat(dir)).isSymbolicLink()) throw new Error("Redirected policy directory.");
    const state = await store.readStateReadonly();
    const affected = state?.lockFile.leafInventory.filter(leaf =>
      (!options.sourceIds?.length || options.sourceIds.includes(leaf.sourceId)) &&
      [...files,...claude].includes(digest(leaf.id) + ".json")) ?? [];
    if (!affected.length) return service.check(options);
    const incoming = new Map<string, Awaited<ReturnType<typeof readIncoming>>>();
    const result = await service.check({
      ...options,
      inspectPrepared: async (root, leaves) => {
        for (const leaf of leaves) {
          if (affected.some(item => item.id === leaf.id && item.sourceId === leaf.sourceId)) {
            incoming.set(leaf.id, await readIncoming(leaf, root));
          }
        }
      },
    });
    if (!result.ok) return result;
    for (const leaf of affected) {
      const candidate = incoming.get(leaf.id);
      if (!candidate) throw new Error(leaf.id + ": missing or unreadable incoming Skill.");
      const filename = digest(leaf.id) + ".json";
      if (claude.includes(filename)) {
        const c = await claudeCopy(store, leaf.id);
        if (!c.saved || !candidate.markdown || (c.intent.sync && !files.includes(filename))) throw Error("Missing policy or Skill");
        const next = invocationDoc(candidate.markdown, c.intent.overrides);
        const previous = invocationDoc(c.base).declared;
        for (const key of ["manual","auto"] as const) {
          if (c.intent.overrides[key] !== undefined && next.flags[key] !== c.current[key] &&
              next.declared[key] !== previous[key]) {
            throw Error(leaf.id + ": upstream conflict on " + key);
          }
        }
        if (c.intent.sync && next.flags.auto !== c.defaults.auto && c.intent.overrides.auto === undefined) {
          throw Error(leaf.id + ": shared invocation default changed");
        }
        const target = path.dirname(c.file);
        const beforeHash = await fingerprint(target);
        replays.push({ harness:"claude-code", sourceId:leaf.sourceId, leafId:leaf.id, target, mode:"local",
          fields:Object.keys(c.intent.overrides), beforeHash, incomingHash:candidate.hash, intentHash:digest(c.saved), output:next.rendered });
        const item = result.data.items.find(row => row.sourceId === leaf.sourceId)!;
        item.localChanges = item.localChanges.filter(change => !(change.scope === "global-target" &&
          change.target === "claude-code" && change.leafId === leaf.id && change.path === target && change.currentHash === beforeHash));
        if (item.status === "changed-here" && !item.localChanges.length) item.status = item.removed.length ? "upstream-removed" :
          item.changed.length || item.added.length ? "update-available" : "up-to-date";
      }
      if (!files.includes(filename)) continue;
      const preview = await prepare(store, leaf.id, { harness: "codex" });
      const { intent, base, disk, expectedDisk, data, saved } = preview;
      if (!intent || !saved || data.conflict || disk !== expectedDisk) {
        throw new Error(leaf.id + ": " + (data.conflict ?? "unreviewed local drift"));
      }
      const policy = policyDocument(candidate.text);
      const desired = intent.mode === "auto";
      if (policy.value !== policyDocument(base).value && policy.value !== desired) {
        throw new Error(leaf.id + ": upstream conflict on " + data.field);
      }
      let output = policy.render(desired);
      const fields = [data.field];
      for (const key of interfaceKeys) {
        const value = intent.ui?.[key];
        if (value === undefined) continue;
        const before = interfaceField(base, key).value;
        const next = interfaceField(candidate.text, key).value;
        if (next !== before && next !== JSON.stringify(value)) throw new Error(leaf.id + ": upstream conflict on interface." + key);
        output = interfaceField(output, key).render(JSON.stringify(value));
        fields.push("interface." + key);
      }
      const target = path.dirname(path.dirname(preview.file));
      const beforeHash = await fingerprint(target);
      replays.push({ sourceId: leaf.sourceId, leafId: leaf.id, target, mode: intent.mode, fields,
        beforeHash, incomingHash: candidate.hash, intentHash: digest(saved), output });
      const item = result.data.items.find(row => row.sourceId === leaf.sourceId)!;
      // Only this exact verified override is intentional. Other local edits keep their usual guards.
      item.localChanges = item.localChanges.filter(change =>
        !(change.scope === "global-target" && change.target === "codex" && change.leafId === leaf.id &&
          change.path === target && change.currentHash === beforeHash));
      if (item.status === "changed-here" && !item.localChanges.length) {
        item.status = item.removed.length ? "upstream-removed" :
          item.changed.length || item.added.length ? "update-available" : "up-to-date";
      }
    }
    const items = replays.map(({ output: _output, ...summary }) => summary);
    const confirmation = digest(JSON.stringify([items, result.data.items.map(item => [
      item.sourceId, { ...item.upstreamRevision, capturedAt: undefined },
    ])]));
    if (result.data.items.every(item => item.status === "up-to-date")) result.data.status = "up-to-date";
    return ok({ ...result.data, codexReplay: { items, confirmation } }, result.warnings);
  } catch (error) {
    return fail({ code: "CODEX_REPLAY_BLOCKED", message: String(error) });
  }
}

// Prepare the final copy before the recovery journal fingerprints target mutations.
// The managed checkout is never edited and the normal transaction still owns deployment.
export async function stagePolicies(store: StateStore, actions: DeploymentAction[], replays: Replay[]) {
  const temporary: string[] = [];
  const expected = new Map<string, string>();
  const cleanup = async () => {
    for (const dir of temporary) await fs.rm(dir, { recursive: true, force: true });
  };
  try {
    for (const replay of replays) {
      const action = actions.find(a => a.target === (replay.harness ?? "codex") && !a.projectId && a.leafId === replay.leafId);
      const saved = await read(await privateRecord(store, replay.harness ? "claude-policies" : "codex-policies", replay.leafId));
      if (!action || action.sourceId !== replay.sourceId || action.strategy !== "copy" ||
          !["noop", "update"].includes(action.kind) || action.targetPath !== replay.target ||
          action.relocateExternalToTargetPath || action.previousTargetPath ||
          !saved || digest(saved) !== replay.intentHash || (await fs.lstat(replay.target)).isSymbolicLink() ||
          await fingerprint(replay.target) !== replay.beforeHash || await fingerprint(action.sourcePath) !== replay.incomingHash) {
        throw new Error("Stale or unsafe Codex replay: " + replay.leafId);
      }
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-flow-policy-"));
      temporary.push(dir);
      const stage = path.join(dir, "copy");
      await fs.cp(action.sourcePath, stage, { recursive: true, verbatimSymlinks: true });
      if (await fingerprint(stage) !== replay.incomingHash) throw new Error("Incoming copy changed.");
      const file = path.join(stage, replay.harness ? "SKILL.md" : config);
      const parent = await fs.lstat(path.dirname(file)).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (parent && !parent.isDirectory()) throw new Error("Unsafe staged agents path.");
      await replace(file, await read(file), replay.output);
      action.sourcePath = stage;
      const stagedHash = await fingerprint(stage);
      expected.set(replay.target, stagedHash);
      action.kind = stagedHash === replay.beforeHash ? "noop" : "update";
    }
    return {
      cleanup,
      async verify() {
        for (const [target, expectedHash] of expected) {
          if (await fingerprint(target) !== expectedHash) throw new Error("Codex replay verification failed.");
        }
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
