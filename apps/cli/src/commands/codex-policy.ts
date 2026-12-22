import type { Command } from "commander";
import { getStateRoot, TARGET_DEFINITIONS } from "@skill-flow/integration/utils/constants";
import { StateStore } from "@skill-flow/storage/state-store";
import { prepare, replace, type Options } from "@skill-flow/query/codex-policy";
import { emitFailure, emitJsonSuccess } from "../io/output.js";

export function registerPolicy(program: Command) {
  program.command("policy <leafId>")
    .description("Inspect or preview Codex implicit invocation for a managed copy")
    .requiredOption("--harness <name>", "Client to check")
    .option("--client-support <state>", "Declared client support: supported, unsupported or unknown")
    .option("--mode <mode>", "follow, auto or manual")
    .option("--display-name <text>", "Optional display name")
    .option("--short-description <text>", "Optional UI summary, never the Skill description")
    .option("--default-prompt <text>", "Optional UI prompt")
    .option("--clear-ui", "Restore upstream UI values while retaining the chosen mode")
    .option("--confirm <digest>", "Apply this exact preview")
    .option("--json", "Print JSON")
    .action(async (leafId: string, options: Options) => {
      const command = "policy";
      const json = options.json;
      try {
        if (options.clientSupport && !["supported", "unsupported", "unknown"].includes(options.clientSupport)) {
          throw new Error("Invalid client support.");
        }
        if (options.harness !== "codex" || options.clientSupport === "unsupported") {
          const capability = Object.hasOwn(TARGET_DEFINITIONS, options.harness) ? "unsupported" : "unknown";
          return emitFailure({ command, json, exitCode: 4, data: { capability },
            errors: [{ code: "HARNESS_CAPABILITY", message: "Codex policy support for this harness is " + capability }] });
        }
        const store = new StateStore(getStateRoot());
        const preview = await prepare(store, leafId, options);
        if (preview.data.conflict) {
          return emitFailure({ command, json, data: preview.data, exitCode: 4,
            errors: [{ code: "POLICY_CONFLICT", message: "Stopped before writing: " + preview.data.conflict }] });
        }
        const confirmed = options.confirm !== undefined;
        if (confirmed) {
          if (!preview.confirmation || preview.confirmation !== options.confirm) throw new Error("Preview again before applying.");
          await store.withMutationLock(async () => {
            const checked = await prepare(store, leafId, options);
            if (checked.confirmation !== options.confirm) throw new Error("Stale policy preview.");
            await replace(checked.file, checked.disk, checked.next);
            try {
              await replace(checked.intentFile, checked.saved, checked.nextIntent);
            } catch (error) {
              await replace(checked.file, checked.next, checked.disk);
              throw error;
            }
          });
        }
        const result = confirmed ? await prepare(store, leafId, options) : preview;
        if (confirmed && (result.data.conflict || result.data.writes)) throw new Error("Post-write verification failed.");
        const data = { ...result.data, confirmation: result.confirmation, written: confirmed, fileWritten: confirmed && preview.disk !== preview.next, capability: "supported" };
        if (json) emitJsonSuccess({ command, data, meta: { dryRun: !confirmed } });
        else console.log(JSON.stringify(data, null, 2));
      } catch (error) {
        emitFailure({ command, json, exitCode: 4, errors: [{ code: "POLICY_BLOCKED", message: String(error) }] });
      }
    });
}
