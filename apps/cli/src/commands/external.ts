import { registerPackage } from "./external-package.js";
import type { Command } from "commander";
import { CLI_EXIT_CODE } from "../io/exit-codes.js";
import { collectOption } from "../io/guardrails.js";
import { emitFailure, emitJsonSuccess } from "../io/output.js";
import { registerEgo } from "./ego.js";
import { checkExternal } from "./external-check.js";
import { planInstall, providerId, runInstall } from "./external-install.js";

function invalid(command: string, json: boolean | undefined, error: unknown) {
  emitFailure({ command, json, exitCode: CLI_EXIT_CODE.USAGE_ERROR, errors: [{
    code: "INVALID_EXTERNAL_INPUT",
    message: error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Invalid evidence file.",
  }] });
}

export function registerExternalCommands(external: Command) {
  registerEgo(external);
  registerPackage(external);
  external.command("install <provider>")
    .description("Preview a fixed external recipe. Repeat with the preview digest to run it.")
    .requiredOption("--part <part>", "program or skills")
    .requiredOption("--scope <scope>", "global or project")
    .option("--project <directory>", "Playwright project directory")
    .option("--skill <name>", "Select a Google Workspace Skill (repeatable)", collectOption, [])
    .option("--confirm <digest>", "Run only the previewed plan")
    .option("--json", "Print JSON")
    .action(async (name, options) => {
      const command = "external install";
      const json = options.json;
      let plan;
      try {
        plan = await planInstall(providerId(name), options);
      } catch (error) {
        return invalid(command, json, error);
      }
      const dryRun = options.confirm === undefined;
      if (!dryRun && (!plan.confirmation || options.confirm !== plan.confirmation)) {
        return emitFailure({ command, json, data: plan, errors: [{
          code: "PLAN_NOT_CONFIRMED", message: "Installer unavailable or plan changed. Preview again.",
        }], exitCode: CLI_EXIT_CODE.GUARDRAIL_BLOCKED });
      }
      if (!dryRun) {
        try {
          await runInstall(plan);
        } catch {
          return emitFailure({ command, json, data: plan, errors: [{
            code: "EXTERNAL_INSTALL_FAILED",
            message: "External command failed. Check for partial changes with the external owner before retrying.",
          }] });
        }
      }
      const data = { ...plan, result: dryRun ? "preview" : "command-completed", activation: "unverified" };
      if (json) emitJsonSuccess({ command, data, meta: { dryRun } });
      else console.log(JSON.stringify(data, null, 2));
    });

  external.command("check <provider>")
    .description("Check one client lookup order offline, without invoking external tools")
    .requiredOption("--entry <client>", "Client identity")
    .requiredOption("--bin-dir <directory>", "Absolute executable directory in priority order", collectOption, [])
    .requiredOption("--skill-root <directory>", "Absolute Skills directory in priority order", collectOption, [])
    .option("--skill <name>", "Skill selection (repeatable)", collectOption, [])
    .option("--evidence <file>", "Prior client observation JSON")
    .option("--json", "Print JSON")
    .action(async (name, options) => {
      const command = "external check";
      const json = options.json;
      try {
        const data = await checkExternal(providerId(name), options);
        if (data.status === "BLOCKED") {
          return emitFailure({ command, json, data, errors: [{
            code: "EXTERNAL_BLOCKED", message: json ? "External dependency or invocation failed." : JSON.stringify(data, null, 2),
          }], exitCode: CLI_EXIT_CODE.GUARDRAIL_BLOCKED });
        }
        const partial = data.status === "PARTIAL";
        const exitCode = partial ? CLI_EXIT_CODE.PARTIAL_SUCCESS : CLI_EXIT_CODE.OK;
        if (json) emitJsonSuccess({ command, data, meta: { partial }, exitCode });
        else {
          console.log(JSON.stringify(data, null, 2));
          process.exitCode = exitCode;
        }
      } catch (error) {
        invalid(command, json, error);
      }
    });
}
