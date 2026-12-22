import fs from "node:fs/promises";
import type { Command } from "commander";
import { getStateRoot } from "@skill-flow/integration/utils/constants";
import { auditFork } from "@skill-flow/query/fork-audit";
import { StateStore } from "@skill-flow/storage/state-store";
import { emitFailure, emitJsonSuccess } from "../io/output.js";

function human(data: Awaited<ReturnType<typeof auditFork>>) {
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
        let config: unknown;
        if (options.config !== undefined) {
          const stat = await fs.lstat(options.config);
          if (!stat.isFile() || stat.size > 65536) throw Error("invalid-config");
          config = JSON.parse(await fs.readFile(options.config, "utf8"));
        }
        const data = await auditFork(new StateStore(getStateRoot()), sourceId, config);
        const exitCode = data.incomplete ? 3 : 0;
        if (options.json) emitJsonSuccess({ command, data, exitCode });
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
