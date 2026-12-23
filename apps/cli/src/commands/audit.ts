import type { Command } from "commander";
import { getStateRoot } from "@skill-flow/integration/utils/constants";
import { auditFork, readAuditDocument } from "@skill-flow/query/fork-audit";
import { StateStore } from "@skill-flow/storage/state-store";
import { emitFailure, emitJsonSuccess } from "../io/output.js";

function human(data: Awaited<ReturnType<typeof auditFork>>) {
  console.log("Audit: " + data.verdict + (data.incomplete ? " (incomplete, exit 3)" : ""));
  const s = data.subscription;
  console.log(`Subscription ${s.sourceId} (${s.kind}) ${s.url ?? "-"} ref=${s.ref ?? "-"} installed=${s.installed ?? "-"}`);
  console.log(`Version ${s.version ?? "-"} mode=${s.versionMode ?? "-"} pinnedInList=${s.pinnedInList}`);
  console.log(`Relationship ${data.relationship}${data.reason ? " (" + data.reason + ")" : ""}`);
  for (const point of [data.upstream, ...data.comparisons]) {
    if (!point) continue;
    console.log(`${point.name} ${point.url} ${point.ref}${point.path ? " path=" + point.path : ""}`);
    console.log(`  baseline=${point.baseline ?? "unknown"} current=${point.current ?? "unknown"}`);
    if (point.path) console.log(`  tree=${point.baselineTree ?? "unknown"} -> ${point.currentTree ?? "unknown"}`);
    console.log(`  ${point.change}${point.reason ? " (" + point.reason + ")" : ""}`);
  }
}

export function registerAudit(program: Command) {
  program.command("audit <sourceId>")
    .description("Read subscription, direct parent and named remote pointers without updating")
    .option("--config <file>", "Trusted JSON file bound to this source id and locator")
    .option("--json", "Print JSON")
    .action(async (sourceId: string, options: { config?: string; json?: boolean }) => {
      const command = "audit";
      try {
        const store = new StateStore(getStateRoot());
        const { raw } = await readAuditDocument(store, sourceId, options.config);
        const config: unknown = raw === null ? undefined : JSON.parse(raw);
        const data = await auditFork(store, sourceId, config);
        const exitCode = data.incomplete ? 3 : 0;
        if (options.json) emitJsonSuccess({
          command, data, exitCode,
          meta: { partial: data.incomplete },
          warnings: data.incomplete ? [{ code: "AUDIT_INCOMPLETE",
            message: "Audit " + data.verdict + ". Check relationship and point reasons before drawing conclusions." }] : [],
        });
        else {
          human(data);
          process.exitCode = exitCode;
        }
      } catch {
        emitFailure({ command, json: options.json, exitCode: 2, errors: [{
          code: "AUDIT_INPUT", message: "Check the source ID, readable state and source-bound audit configuration.",
        }] });
      }
    });
}
