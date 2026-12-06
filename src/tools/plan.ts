import { fail, ok, type PlanItem, type PlanStatus, type Tool } from "./types.ts";

const STATUS_WORDS: Record<string, PlanStatus> = {
  pending: "pending",
  todo: "pending",
  open: "pending",
  notstarted: "pending",
  planned: "pending",
  waiting: "pending",
  inprogress: "in_progress",
  doing: "in_progress",
  active: "in_progress",
  started: "in_progress",
  working: "in_progress",
  current: "in_progress",
  completed: "completed",
  complete: "completed",
  done: "completed",
  finished: "completed",
  closed: "completed",
  cancelled: "completed",
  canceled: "completed",
  skipped: "completed",
};

const MARK: Record<PlanStatus, string> = { pending: "[ ]", in_progress: "[>]", completed: "[x]" };

export function renderPlan(items: readonly PlanItem[]): string {
  if (!items.length) return "The plan is empty.";
  const done = items.filter((i) => i.status === "completed").length;
  return [`Plan (${done} of ${items.length} done):`, ...items.map((i) => `${MARK[i.status]} ${i.text}`)].join("\n");
}

export const openItems = (items: readonly PlanItem[]): PlanItem[] => items.filter((i) => i.status !== "completed");

export const planTool: Tool = {
  name: "plan",
  description:
    "Keep a short checklist of the steps of this task, and keep it current: send the whole list each time, each step pending, in_progress or completed (one in_progress at a time). Use it for any task with several steps. Mark a step completed only once it is done and checked.",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        description: "The whole plan, in order.",
        items: {
          type: "object",
          properties: {
            text: { type: "string", description: "The step, in a few words." },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          },
          required: ["text", "status"],
          additionalProperties: false,
        },
      },
    },
    required: ["items"],
    additionalProperties: false,
  },
  readOnly: false,
  kind: "think",
  aliases: ["todo", "todos", "todowrite", "updateplan", "setplan", "writetodos", "tasklist", "updatetodos", "checklist", "updatechecklist", "planupdate"],
  argAliases: { todos: "items", steps: "items", tasks: "items", plan: "items", entries: "items", list: "items", checklist: "items", todolist: "items" },
  normalize(args, repairs) {
    const out = { ...args };
    let items = out.items;
    if (typeof items === "string" && !/^\s*\[/.test(items)) {
      // A plan given as text: one step a line, a leading [x] or "done" read as its status.
      items = items
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const m = /^(?:[-*]|\d+[.)])?\s*\[([ xX>~-])\]\s*(.*)$/.exec(line);
          if (m) return { text: m[2]!, status: m[1] === " " ? "pending" : /[xX]/.test(m[1]!) ? "completed" : "in_progress" };
          return { text: line.replace(/^(?:[-*]|\d+[.)])\s*/, ""), status: "pending" };
        });
      repairs.push("read a plan written as text");
    }
    if (Array.isArray(items)) {
      items = items.map((item: unknown) => {
        if (typeof item === "string") return { text: item, status: "pending" };
        if (!item || typeof item !== "object") return item;
        const o = item as Record<string, unknown>;
        const text = o.text ?? o.content ?? o.step ?? o.task ?? o.description ?? o.title ?? o.name ?? o.activeForm;
        let status = o.status ?? o.state ?? (o.done === true || o.completed === true ? "completed" : undefined) ?? "pending";
        if (typeof status === "string") {
          const word = STATUS_WORDS[status.toLowerCase().replace(/[^a-z]/g, "")];
          if (word && word !== status) {
            repairs.push(`read status ${JSON.stringify(status)} as ${JSON.stringify(word)}`);
            status = word;
          }
        }
        return { text, status };
      });
    }
    out.items = items;
    return out;
  },
  title: () => "Update the plan",
  async run(args, ctx) {
    const items = (args.items as PlanItem[]).map((i) => ({ text: String(i.text).trim(), status: i.status })).filter((i) => i.text);
    if (!items.length && ctx.state.plan.length) return fail("The plan can't be emptied this way: mark finished steps completed instead.");
    ctx.state.plan = items;
    ctx.onPlan?.(items);
    const open = openItems(items).length;
    return ok(`${renderPlan(items)}${open ? "" : "\nEvery step is completed."}`);
  },
};
