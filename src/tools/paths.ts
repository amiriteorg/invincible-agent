import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FileAccess, ToolContext } from "./types.ts";

/**
 * A path with every symlink in it resolved, as far as it exists: for a file not yet written, its nearest existing
 * folder; a dangling symlink is followed to where it points (writing to it would create its target).
 */
export function realish(abs: string, depth = 0): string {
  try {
    return realpathSync(abs);
  } catch {
    // not all of it exists
  }
  if (depth < 40) {
    try {
      if (lstatSync(abs).isSymbolicLink()) return realish(resolve(dirname(abs), readlinkSync(abs)), depth + 1);
    } catch {
      // not there at all
    }
  }
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(realish(parent, depth + 1), basename(abs));
}

export function isInside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export interface ResolvedPath {
  abs: string;
  /** Relative to the working directory when inside it, else absolute. */
  display: string;
  inside: boolean;
}

export function resolvePath(root: string, raw: string): ResolvedPath {
  let p = raw.trim();
  if (p.startsWith("file://")) {
    try {
      p = fileURLToPath(p);
    } catch {
      // not a file URL after all
    }
  }
  if (p === "~" || p.startsWith("~/")) p = homedir() + p.slice(1);
  const abs = realish(resolve(root, p));
  const inside = isInside(root, abs);
  return { abs, display: inside ? relative(root, abs) || "." : abs, inside };
}

/** Null if the tools may touch the path; else why not. Outside the working directory needs --allow-outside or the client's permission. */
export async function checkAccess(ctx: ToolContext, path: ResolvedPath, write: boolean): Promise<string | null> {
  if (path.inside || ctx.allowOutside) return null;
  // A tool output the session saved whole (too long for the model's message) is the model's to read again.
  if (!write && isInside(ctx.shell.outputsDir, path.abs)) return null;
  const allowed = await ctx.permissions.ask("outside", {
    toolCallId: ctx.callId,
    title: `${write ? "Write" : "Read"} ${path.abs}, outside the working directory`,
    toolKind: write ? "edit" : "read",
    rawInput: { path: path.abs },
  });
  if (allowed) return null;
  return `${path.abs} is outside the working directory (${ctx.root}). The file tools only work inside it; the operator can allow more with --allow-outside.`;
}

/** Why a path isn't there, with what is: the folder's entries, or the same path from the shell's directory. */
export function notFound(ctx: ToolContext, raw: string, path: ResolvedPath): string {
  const parts = [`No such file or folder: ${path.display}.`];
  const parent = dirname(path.abs);
  if (existsSync(parent)) {
    try {
      const names = readdirSync(parent).sort();
      const want = basename(path.abs).toLowerCase();
      const alike = names.filter(
        (n) => n.toLowerCase() === want || n.toLowerCase().includes(want.replace(/\.[^.]+$/, "")) || want.includes(n.toLowerCase().replace(/\.[^.]+$/, "")),
      );
      if (alike.length && alike.length < names.length) parts.push(`Similar names there: ${alike.slice(0, 10).join(", ")}.`);
      else if (names.length)
        parts.push(`${relative(ctx.root, parent) || "The working directory"} has: ${names.slice(0, 30).join(", ")}${names.length > 30 ? ", …" : ""}.`);
    } catch {
      // unreadable folder
    }
  } else parts.push(`Its folder ${isInside(ctx.root, parent) ? relative(ctx.root, parent) || "." : parent} doesn't exist either.`);
  if (!isAbsolute(raw.trim()) && ctx.shell.cwd !== ctx.root) {
    const fromShell = resolve(ctx.shell.cwd, raw.trim());
    if (existsSync(fromShell))
      parts.push(`Relative paths start from the working directory (${ctx.root}), not the shell's (${ctx.shell.cwd}): ${fromShell} exists.`);
  }
  return parts.join(" ");
}

export function isDirectory(abs: string): boolean {
  try {
    return statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

export const localFiles: FileAccess = {
  viaClient: false,
  readText: (abs) => readFile(abs, "utf8"),
  async writeText(abs, content) {
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  },
};
