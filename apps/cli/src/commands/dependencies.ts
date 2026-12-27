import type { Command } from "commander";
import { dependencyRequest } from "../dependency-service.js";
import type { Request } from "../dependencies.js";
import { collectOption } from "../io/guardrails.js";
import { emitFailure, emitJsonSuccess } from "../io/output.js";

export function registerDependencies(program: Command) {
  const group = program.command("dependencies").alias("deps")
    .description("Manage Skill relationships without changing Skill documents or uninstalling programs");
  for (const [action, description] of Object.entries({
    list: "List Skills, references and installation owners",
    add: "Register one local program or preview npm adoption",
    link: "Reference one existing program or another Skill",
    check: "Check each selected installation once, without upgrading",
    usages: "Show maintenance owner and every user of one program",
    update: "Preview a single owner-authorized update or confirm that preview",
    transfer: "Transfer one installation to an existing user",
    unlink: "Remove a reference without uninstalling",
  })) {
    const cmd = group.command(action).description(description).option("--json", "Print JSON");
    if (action !== "usages") {
      if (["list","check"].includes(action)) cmd.option("--skill <leafId>", "Limit to one Skill");
      else cmd.requiredOption("--skill <leafId>", "Skill leaf ID from dependencies list");
    }
    if (["usages","transfer","update"].includes(action)) cmd.requiredOption("--program <id>", "Document ID or instance");
    if (["add","link","unlink"].includes(action)) cmd.option("--program <id>", "Document ID or absolute path");
    if (["link","unlink","transfer"].includes(action)) cmd.option("--target <leafId>", "Other Skill");
    if (["add","link"].includes(action)) cmd.option("--role <role>", "primary or companion");
    if (action === "add") cmd.option("--npm <package>", "Existing npm global")
      .option("--bin <name>", "Executable name").option("--prefix <path>", "Original global prefix")
      .option("--root <directory>", "Client executable search directory, in order", collectOption, []);
    if (["add","link","update"].includes(action)) cmd.option("--confirm <digest>", "Approve the exact preview");
    cmd.action(async (options: Request & { root?: string[]; json?: boolean }) => {
      const command = "dependencies " + action;
      try {
        const data = await dependencyRequest({ ...options, action, ...(options.root?.length && { roots: options.root }) });
        if (options.json) emitJsonSuccess({ command, data });
        else console.log(JSON.stringify(data, null, 2));
      } catch (error) {
        emitFailure({ command, json: options.json, exitCode: 4, errors: [{
          code: "DEPENDENCY_BLOCKED", message: error instanceof Error ? error.message : "Dependency request failed.",
        }] });
      }
    });
  }
}
