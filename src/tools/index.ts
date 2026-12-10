import { bashTools, type BashToolOptions } from "./bash.ts";
import { editTool, readTool, writeTool } from "./files.ts";
import { applyPatchTool } from "./patch.ts";
import { planTool } from "./plan.ts";
import { ToolRegistry } from "./registry.ts";
import { globTool, grepTool } from "./search.ts";
import { terminalTools } from "./terminal/tools.ts";

/** The agent's tools, in the order the model is offered them. */
export function defaultTools(options: BashToolOptions = {}): ToolRegistry {
  const [bash, bashOutput, bashKill, verify] = bashTools(options);
  return new ToolRegistry([
    bash!,
    readTool,
    editTool,
    applyPatchTool,
    writeTool,
    globTool,
    grepTool,
    planTool,
    bashOutput!,
    bashKill!,
    verify!,
    ...terminalTools,
  ]);
}
