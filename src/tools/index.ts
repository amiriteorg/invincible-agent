import { bashTools, type BashToolOptions } from "./bash.ts";
import { editTool, readTool, writeTool } from "./files.ts";
import { planTool } from "./plan.ts";
import { ToolRegistry } from "./registry.ts";
import { globTool, grepTool } from "./search.ts";
import { terminalTools } from "./terminal/tools.ts";

/** The agent's tools, in the order the model is offered them. */
export function defaultTools(options: BashToolOptions = {}): ToolRegistry {
  const [bash, bashOutput, bashKill] = bashTools(options);
  return new ToolRegistry([bash!, readTool, editTool, writeTool, globTool, grepTool, planTool, bashOutput!, bashKill!, ...terminalTools]);
}
