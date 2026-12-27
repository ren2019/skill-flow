import { inspectGit, applyGit, GitPackageError } from "../git-package.js";
import type { Command } from "commander";
import { emitFailure, emitJsonSuccess } from "../io/output.js";
import { checks, digest, managerPath, PackagePlanChanged, reviewedConfig, runManager } from "./package-config.js";
import { observe, type Observation } from "./package-observation.js";

type Options = { action: string; review?: string; confirm?: string; consentAdopt?: string; runningVersion?: string; json?: boolean };

function decide(before: Observation, action: string) {
  const { app, owner, cli } = before;
  const exists = app && app.identity !== "missing";
  const unmanaged = exists && owner.state === "absent";
  const conflict = cli.some(x => x.lookup.selected && x.status !== "located" &&
    !(unmanaged && app.launcher && x.lookup.selected.realPath === app.launcher.realPath &&
      !x.lookup.selected.problem && !x.lookup.shadowed.length));
  if (owner.state === "failed" || owner.state === "unknown") return "registration-unverified";
  if (exists && app.identity !== "bundle-id-match") return "app-identity-unverified";
  if (unmanaged && action !== "adopt") return "unmanaged-app-needs-separate-consent";
  if (action === "adopt" && !unmanaged) return "adoption-not-applicable";
  if (action === "check") return "inspection-only";
  if (before.skills.some(row => row.private && (row.insideApp || row.status !== "linked"))) {
    return "private-skill-not-independent";
  }
  if (conflict) return "cli-ownership-unverified";
  if (action === "adopt") return app?.launcher ? "ready" : "bundle-launcher-unverified";
  if (action === "install") return owner.state === "installed" ? "already-registered" : "ready";
  if (owner.state !== "installed") return "not-registered";
  if (app) {
    if (!app.launcher) return "bundle-launcher-unverified";
    if (app.disk !== owner.version) return "disk-receipt-drift";
    if (owner.outdated === undefined) return "update-unverified";
    if (!owner.outdated) return app.restartPending ? "restart-pending" : "already-current";
  }
  return "ready";
}

function assessment(state: Observation) {
  const { owner, app, cli, skills } = state;
  const items = [...cli, ...skills];
  const guidance: string[] = [];
  if (owner.state === "unknown" || owner.state === "failed") guidance.push("Review the manager receipt before retrying.");
  if (app?.restartPending) guidance.push("Running version differs from disk. Restart manually when convenient.");
  if (app && owner.state === "installed" && app.disk !== owner.version) {
    guidance.push("Check disk and manager receipt independently. The App may have self-updated.");
  }
  if (items.some(x => x.status === "guidance")) guidance.push("Check first launch, PATH and Skill setup in the selected client.");
  if (owner.state !== "installed" || (app && app.identity !== "bundle-id-match")) guidance.push("Verify package registration and target.");
  if (items.some(x => x.status === "unknown")) guidance.push("Review unverified entry ownership and search order.");
  const failed = owner.state === "failed" || app?.identity === "mismatch" || items.some(x => x.status === "failed");
  const partial = guidance.length > 0 || items.some(x => x.status === "unknown") || (app && owner.outdated === undefined);
  return { guidance, status: failed ? "failed" : partial ? "partial" : "checked" };
}

export async function packagePreview(id: string, options: Options) {
  const { action, runningVersion } = options;
  const { config, review, file } = await reviewedConfig(id);
  if (review !== options.review) throw Error("Review the current local configuration first.");
  const executable = await managerPath(config);
  const before = await observe(config, executable, runningVersion);
  const inspected = config.git ? await inspectGit({ config, file, executable, action, before, review }) : undefined;
  const reason = inspected?.reason ?? decide(before, action);
  const args = inspected ? (action === "update" ? inspected.git.build : config.check) :
    action === "adopt" ? ["install", "--cask", "--adopt", config.package] :
    action === "install" ? config.install : action === "update" ? config.update : config.check;
  const plan = { id, file, review, action, ...(config.prefix && { prefix: config.prefix }), manager: config.manager, executable, args, package: config.package,
    source: config.source, scope: "global", components: { app: config.app, cli: config.cli, skills: config.skills },
    ...(inspected && { git: inspected.git }),
    impact: inspected ? inspected.impact : action === "adopt" ? "Ask Brew to register the existing App. Stop on refusal. No fallback." :
      action === "check" ? "Read manager registration and local entries only." :
        "One external package operation. May download dependencies and run package installation hooks. Recheck every entry.",
    before, reason, ...assessment(before) };
  const token = reason === "ready" && plan.status !== "failed" ? digest(JSON.stringify(plan)) : null;
  return { config, plan: { ...plan, confirmation: action === "adopt" ? null : token,
    adoptionConsent: action === "adopt" ? token : null } };
}

export function registerPackage(external: Command) {
  external.command("package <id>")
    .description("Review a local external package and its client entries")
    .option("--action <name>", "check, install, update or adopt", "check")
    .option("--review <sha256>", "Approve the exact local document for manager inspection")
    .option("--running-version <version>", "User-observed running App version, never an update trigger")
    .option("--confirm <digest>", "Approve an install or update preview")
    .option("--consent-adopt <digest>", "Separately authorize adoption of this existing App or Git installation")
    .option("--json", "Print JSON")
    .action(async (id: string, options: Options) => {
      const command = "external package";
      const { json, action, confirm, consentAdopt } = options;
      function reply(data: unknown, code: 0 | 1 | 2 | 3 | 4, message = "") {
        if (code !== 0 && code !== 3) {
          return emitFailure({ command, json, data, exitCode: code, errors: [{ code: "EXTERNAL_PACKAGE_BLOCKED",
            message: !json && data ? JSON.stringify(data, null, 2) + "\n" + message : message }] });
        }
        if (json) emitJsonSuccess({ command, data, exitCode: code, meta: { partial: code === 3 } });
        else { console.log(JSON.stringify(data, null, 2)); process.exitCode = code; }
      }
      try {
        if (!["install", "update", "adopt", "check"].includes(action) ||
            (options.runningVersion !== undefined && !/^\d+(\.\d+)*$/.test(options.runningVersion)) ||
            (consentAdopt !== undefined && action !== "adopt") ||
            (confirm !== undefined && action !== "install" && action !== "update")) {
          return reply(null, 2, "Invalid action, running version or confirmation type.");
        }
        const approval = consentAdopt ?? confirm;
        if (options.review === undefined && approval === undefined) {
          const document = await reviewedConfig(id);
          return reply({ ...document, inspectionCommands: checks(document.config),
            ...(document.config.git && { inspectionImpact: "Fetch the configured Git branch into temporary storage and verify the installation and Skill trees." }),
            result: "review-required" }, 0);
        }
        // Rebuild the plan on every invocation, including manager identity,
        // registration, App, client search order and source fingerprints.
        const { config, plan } = await packagePreview(id, options);
        if (approval === undefined) {
          const blocked = plan.status === "failed" || (action !== "check" && plan.reason !== "ready" &&
            !["restart-pending", "already-registered", "already-current"].includes(plan.reason));
          return reply(plan, blocked ? 4 : plan.status === "partial" && plan.reason !== "ready" ? 3 : 0, plan.reason);
        }
        if (!approval || approval !== (plan.adoptionConsent ?? plan.confirmation) ||
            (await reviewedConfig(id)).review !== plan.review) return reply(
              { ...plan, confirmation: null, adoptionConsent: null }, 4, "Changed or unavailable plan.");
        if (config.git && plan.git) {
          const {data, code} = await applyGit({ config, file: plan.file, executable: plan.executable,
            action, before: plan.before, review: plan.review }, plan.git);
          return reply(data, code, data.status);
        }
        const {data, code} = await applyPackage(config, plan, action, options.runningVersion);
        return reply(data, code, code === 1 ? "Inspect the external owner for partial changes. No retry or cleanup." : "");
      } catch (error) {
        if (error instanceof GitPackageError) return reply(null, 4, error.message);
        return reply(null, 4, "Check the local private configuration, review digest and package manager identity.");
      }
    });
}

export async function applyPackage(config: Awaited<ReturnType<typeof packagePreview>>["config"],
  plan: Awaited<ReturnType<typeof packagePreview>>["plan"], action: string, runningVersion?: string) {
  if (config.git) throw Error("Git packages require a verified transaction.");
  let failed = false;
  try {
    await runManager(config, plan.executable, plan.args, plan);
  } catch (error) {
    if (error instanceof PackagePlanChanged) throw error;
    failed = true;
  }
  const after = await observe(config, plan.executable, runningVersion);
  const assessmentAfter = assessment(after);
  if (action === "update" && assessmentAfter.status !== "failed" &&
      (after.owner.outdated || after.owner.version === plan.before.owner.version)) {
    assessmentAfter.status = "partial";
    assessmentAfter.guidance.push("No verified update. Recheck the manager version and outstanding updates.");
  }
  const privateChanged = plan.before.skills.some((row, i) => row.private &&
    JSON.stringify(row) !== JSON.stringify(after.skills[i]));
  const data = { ...plan, confirmation: null, adoptionConsent: null, after, ...assessmentAfter,
    result: failed ? "command-failed" : "command-completed", privateChanged };
  if (failed || privateChanged || data.status === "failed" || after.owner.state === "absent") {
    return {data: {...data, status:"failed"}, code:1 as const};
  }
  return {data, code:data.status === "partial" ? 3 as const : 0 as const};
}
