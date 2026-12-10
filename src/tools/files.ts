import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { imageInfo, type ImageInfo } from "../util/images.ts";
import { writesMaskedSecret } from "../util/secrets.ts";
import { formatInt, numberLines, plural } from "../util/text.ts";
import { applyEdit, snippetAround } from "./edit-apply.ts";
import { checkAccess, isDirectory, notFound, resolvePath, type ResolvedPath } from "./paths.ts";
import { syntaxAfterEdit } from "./syntax.ts";
import { fail, ok, type Tool, type ToolContext, type ToolResult } from "./types.ts";

export const READ_LINES = 2000;
/** A line number as read writes it: right-aligned in six columns, then a tab. */
const READ_NUMBER = /^(?=[ \d]{6}\t| ?\d{7,}\t)( *)(\d+)\t/;
const LINE_CHARS = 2000;
const READ_CHARS = 60_000;
const MAX_TEXT_BYTES = 20 * 1024 * 1024;
/** The largest image shown: base64 adds a third, and APIs refuse an image over 5 MB. */
export const MAX_IMAGE_BYTES = 3_750_000;
/**
 * The most pixels an image's side may have: current models (Anthropic's high-resolution tier) scale anything larger
 * down to it anyway, and over 20 images a request each must be at most 3000 px or the API refuses the request.
 */
export const MAX_IMAGE_SIDE = 2576;
const IMAGE_LABEL: Record<ImageInfo["mediaType"], string> = { "image/png": "PNG", "image/jpeg": "JPEG", "image/gif": "GIF", "image/webp": "WebP" };

/** An image file's type and size, from its first bytes (a JPEG's size can come after a large EXIF block). */
function imageAt(abs: string, size: number): ImageInfo | null {
  const fd = openSync(abs, "r");
  try {
    const buf = Buffer.alloc(Math.min(size, 256 * 1024));
    readSync(fd, buf, 0, buf.length, 0);
    return imageInfo(buf);
  } finally {
    closeSync(fd);
  }
}

/** An image file read: shown to a model that takes images, else said what it is, with a way to look at it. */
function readImage(ctx: ToolContext, path: ResolvedPath, size: number, info: ImageInfo): ToolResult {
  const what = `a ${info.width}×${info.height} ${IMAGE_LABEL[info.mediaType]} image`;
  if (!ctx.images) {
    return fail(
      `${path.display} is ${what} (${formatInt(size)} bytes), and this model isn't shown images: look at it with a command (file, identify, or python3 with PIL), or analyse it in code.`,
      { errorKind: "image_unsupported" },
    );
  }
  if (size > MAX_IMAGE_BYTES || info.width > MAX_IMAGE_SIDE || info.height > MAX_IMAGE_SIDE) {
    const why = size > MAX_IMAGE_BYTES ? `of ${formatInt(size)} bytes, too large to show` : `too large to show (more than ${MAX_IMAGE_SIDE} pixels a side)`;
    const side = MAX_IMAGE_SIDE;
    return fail(
      `${path.display} is ${what} ${why}: make a smaller copy, at most ${side} pixels a side (python3 with PIL: Image.thumbnail((${side}, ${side})); ffmpeg -i in -vf scale=${side}:${side}:force_original_aspect_ratio=decrease out.png; convert in -resize ${side}x${side} out.png), and read that.`,
      { errorKind: "image_too_large" },
    );
  }
  const data = readFileSync(path.abs).toString("base64");
  return ok(`${path.display}: ${what} (${formatInt(size)} bytes), shown below.`, {
    images: [{ mediaType: info.mediaType, data, width: info.width, height: info.height }],
    locations: [{ path: path.abs }],
  });
}
const LIST_ENTRIES = 500;

const pathParam = { type: "string" as const, description: "The file's path, relative to the working directory or absolute." };
const pathAliases = {
  filepath: "path",
  file: "path",
  filename: "path",
  targetfile: "path",
  absolutepath: "path",
  pathtofile: "path",
  fullpath: "path",
  relativepath: "path",
  uri: "path",
};

/** The first 8 KB of a local file hold a NUL byte. */
function looksBinary(abs: string): boolean {
  let fd: number;
  try {
    fd = openSync(abs, "r");
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

function listFolder(path: ResolvedPath): ToolResult {
  let entries: string[];
  try {
    entries = readdirSync(path.abs, { withFileTypes: true })
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort();
  } catch (error) {
    return fail(`${path.display} is a folder that can't be listed: ${(error as Error).message}`, { errorKind: "unreadable" });
  }
  const shown = entries.slice(0, LIST_ENTRIES);
  const more = entries.length > LIST_ENTRIES ? `\n(${formatInt(entries.length - LIST_ENTRIES)} more not shown: use glob or bash to narrow it down.)` : "";
  return ok(`${path.display} is a folder with ${plural(entries.length, "entry", "entries")}:\n${shown.join("\n")}${more}`);
}

/**
 * Content that is `read`'s output pasted whole (every line numbered as read numbers it: right-aligned in six
 * columns, consecutive), without the numbers; null otherwise. A TSV whose first column counts 1, 2, 3 is not that.
 */
function withoutReadNumbers(content: string): string | null {
  const lines = content.split("\n");
  const body = lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;
  if (body.length < 2) return null;
  let expect: number | null = null;
  for (const line of body) {
    const m = READ_NUMBER.exec(line);
    if (!m) return null;
    const n = Number(m[2]);
    if (expect !== null && n !== expect) return null;
    expect = n + 1;
  }
  return lines.map((l) => l.replace(READ_NUMBER, "")).join("\n");
}

/** A file changed: noted for the stop check (changed since the last run) and the summary. */
export function noteEdit(ctx: ToolContext, display: string): void {
  ctx.state.lastEditSeq = ctx.state.seq;
  ctx.state.editedSinceRun.add(display);
  ctx.state.editedSinceVerify.add(display);
  ctx.state.edited.add(display);
}

/** A file's text, through the client's buffers when it offers them; null when there's none. */
export async function readExisting(ctx: ToolContext, path: ResolvedPath): Promise<string | null> {
  if (!existsSync(path.abs) && !ctx.files.viaClient) return null;
  try {
    return await ctx.files.readText(path.abs);
  } catch {
    return null;
  }
}

export const readTool: Tool = {
  name: "read",
  description: `Read a text file, its lines numbered (the number, a tab, then the line): up to ${formatInt(READ_LINES)} lines from offset (1 = the first line). A folder is listed. An image (PNG, JPEG, GIF, WebP) is shown to you when you take images. Read a file before you edit it; for a long file, read the part you need with offset and limit.`,
  parameters: {
    type: "object",
    properties: {
      path: pathParam,
      offset: { type: "integer", minimum: 1, description: "The first line to show (default 1)." },
      limit: { type: "integer", minimum: 1, maximum: READ_LINES, description: `How many lines to show (default ${formatInt(READ_LINES)}).` },
    },
    required: ["path"],
    additionalProperties: false,
  },
  readOnly: true,
  kind: "read",
  aliases: [
    "readfile",
    "view",
    "viewfile",
    "cat",
    "open",
    "openfile",
    "getfile",
    "fileread",
    "readtextfile",
    "readfilecontent",
    "showfile",
    "ls",
    "listdir",
    "listdirectory",
    "readdir",
  ],
  argAliases: {
    ...pathAliases,
    startline: "offset",
    linestart: "offset",
    line: "offset",
    from: "offset",
    start: "offset",
    lineoffset: "offset",
    startlinenumber: "offset",
    lines: "limit",
    count: "limit",
    numlines: "limit",
    maxlines: "limit",
    length: "limit",
    linecount: "limit",
  },
  normalize(args, repairs) {
    const out = { ...args };
    // A folder listing asked for without a path (ls): the working directory.
    if (out.path === undefined) {
      const dir = out.dir ?? out.directory ?? out.folder;
      out.path = typeof dir === "string" ? dir : ".";
      delete out.dir;
      delete out.directory;
      delete out.folder;
      repairs.push(`read a missing path as ${JSON.stringify(out.path)}`);
    }
    // end_line, or a view_range [start, end], as offset and limit.
    const end = out.end_line ?? out.endline ?? out.line_end ?? out.end ?? out.to;
    const range = out.view_range ?? out.range ?? out.lines_range;
    if (Array.isArray(range) && range.length === 2 && range.every((n) => typeof n === "number" || /^-?\d+$/.test(String(n)))) {
      const [a, b] = range.map(Number) as [number, number];
      out.offset = Math.max(1, a);
      if (b > 0 && b >= a) out.limit = b - a + 1;
      repairs.push("read a line range as offset and limit");
    } else if (end !== undefined && Number.isFinite(Number(end))) {
      const from = Number(out.offset ?? 1);
      if (Number(end) >= from) out.limit = Number(end) - from + 1;
      repairs.push("read end_line as limit");
    }
    for (const k of ["end_line", "endline", "line_end", "end", "to", "view_range", "range", "lines_range"]) delete out[k];
    return out;
  },
  title: (args) => `Read ${String(args.path ?? "")}`,
  async run(args, ctx) {
    const raw = String(args.path);
    const path = resolvePath(ctx.root, raw);
    const denied = await checkAccess(ctx, path, false);
    if (denied) return fail(denied, { errorKind: "path_denied" });
    if (!existsSync(path.abs) && !ctx.files.viaClient) return fail(notFound(ctx, raw, path), { errorKind: "not_found" });
    if (isDirectory(path.abs)) return listFolder(path);
    if (existsSync(path.abs)) {
      const size = statSync(path.abs).size;
      const image = size ? imageAt(path.abs, size) : null;
      if (image) return readImage(ctx, path, size, image);
      if (looksBinary(path.abs))
        return fail(`${path.display} is a binary file (${formatInt(size)} bytes): look at it with a command (file, xxd, od, strings).`, {
          errorKind: "binary",
        });
      if (size > MAX_TEXT_BYTES)
        return fail(`${path.display} is ${formatInt(size)} bytes, too large to read whole: use bash (head, tail, sed -n, grep) to look at the part you need.`, {
          errorKind: "too_large",
        });
    }
    let text: string;
    try {
      text = await ctx.files.readText(path.abs);
    } catch (error) {
      return existsSync(path.abs)
        ? fail(`${path.display} can't be read: ${(error as Error).message}`, { errorKind: "unreadable" })
        : fail(notFound(ctx, raw, path), { errorKind: "not_found" });
    }
    if (text === "") return ok(`${path.display} is empty.`, { locations: [{ path: path.abs }] });
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const total = lines.length;
    const from = typeof args.offset === "number" ? args.offset : 1;
    const limit = typeof args.limit === "number" ? args.limit : READ_LINES;
    if (from > total) return fail(`${path.display} has ${plural(total, "line")}: there is nothing from line ${from}.`, { errorKind: "range" });
    const shown: string[] = [];
    let chars = 0;
    for (let i = from - 1; i < Math.min(total, from - 1 + limit); i++) {
      const line = lines[i]!.replace(/\r$/, "");
      chars += Math.min(line.length, LINE_CHARS) + 8;
      if (chars > READ_CHARS && shown.length) break;
      shown.push(line);
    }
    const last = from + shown.length - 1;
    const header = from === 1 && last === total ? `${path.display} (${plural(total, "line")}):` : `${path.display}: lines ${from}-${last} of ${total}`;
    const more = last < total ? `\n(${formatInt(total - last)} more lines: read on with offset ${last + 1}.)` : "";
    return ok(`${header}\n${numberLines(shown, from, LINE_CHARS)}${more}`, { locations: [{ path: path.abs, line: from }] });
  },
};

export const writeTool: Tool = {
  name: "write",
  description: "Write a whole file: created, or replaced if it exists, with any missing folders made. To change part of an existing file, use edit.",
  parameters: {
    type: "object",
    properties: {
      path: pathParam,
      content: { type: "string", description: "The whole content of the file." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  readOnly: false,
  kind: "edit",
  aliases: ["writefile", "createfile", "create", "savefile", "filewrite", "writetofile", "newfile", "putfile", "overwritefile"],
  argAliases: {
    ...pathAliases,
    contents: "content",
    text: "content",
    filetext: "content",
    data: "content",
    body: "content",
    code: "content",
    filecontent: "content",
    filecontents: "content",
    newcontent: "content",
    source: "content",
  },
  title: (args) => `Write ${String(args.path ?? "")}`,
  async run(args, ctx) {
    const masked = writesMaskedSecret(String(args.content));
    if (masked) return fail(masked, { errorKind: "masked_secret" });
    const raw = String(args.path);
    const path = resolvePath(ctx.root, raw);
    const denied = await checkAccess(ctx, path, true);
    if (denied) return fail(denied, { errorKind: "path_denied" });
    if (isDirectory(path.abs)) return fail(`${path.display} is a folder, not a file.`, { errorKind: "is_folder" });
    let content = String(args.content);
    let note = "";
    const unnumbered = withoutReadNumbers(content);
    if (unnumbered !== null) {
      content = unnumbered;
      note = " (read's line numbers, copied into the content, were taken out)";
    }
    const before = await readExisting(ctx, path);
    if (before === content) return ok(`${path.display} already has exactly this content: nothing changed.`);
    const diff = { path: path.abs, oldText: before, newText: content };
    if (
      !(await ctx.permissions.ask("edit", { toolCallId: ctx.callId, title: `Write ${path.display}`, toolKind: "edit", rawInput: { path: path.abs }, diff }))
    ) {
      return fail("The user declined this change. Don't make it again; choose another approach or explain what you need.", { errorKind: "declined" });
    }
    try {
      await ctx.files.writeText(path.abs, content);
    } catch (error) {
      return fail(`${path.display} could not be written: ${(error as Error).message}`, { errorKind: "write_failed" });
    }
    noteEdit(ctx, path.display);
    const syntax = await syntaxAfterEdit(ctx, path.display, before, content);
    const lines = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
    const size = `${plural(lines, "line")}, ${plural(Buffer.byteLength(content), "byte")}`;
    const what =
      before === null
        ? `Created ${path.display} (${size})`
        : `Replaced ${path.display} (${size}; it had ${plural(before.split("\n").length - (before.endsWith("\n") ? 1 : 0), "line")})`;
    return ok(`${what}${note}.${syntax ? `\n${syntax.note}` : ""}`, { diff, locations: [{ path: path.abs }], ...(syntax?.broken ? { syntaxErrors: 1 } : {}) });
  },
};

export const editTool: Tool = {
  name: "edit",
  description:
    "Change part of a file: old_string, exactly as it is in the file (copied from read, without the line numbers), becomes new_string. Give enough surrounding lines that old_string is found once, or set replace_all to change every place it is found. If no exact match is found, whole lines are matched ignoring whitespace differences, when that finds a single place.",
  parameters: {
    type: "object",
    properties: {
      path: pathParam,
      old_string: { type: "string", description: "The text to replace, exactly as it is in the file." },
      new_string: { type: "string", description: "What it becomes." },
      replace_all: { type: "boolean", description: "Replace every place old_string is found (default: it must be found once)." },
    },
    required: ["path", "old_string", "new_string"],
    additionalProperties: false,
  },
  readOnly: false,
  kind: "edit",
  aliases: [
    "editfile",
    "strreplace",
    "replace",
    "replaceinfile",
    "applyedit",
    "searchreplace",
    "searchandreplace",
    "modifyfile",
    "fileedit",
    "updatefile",
    "replacestring",
    "multiedit",
  ],
  argAliases: {
    ...pathAliases,
    oldstr: "old_string",
    old: "old_string",
    oldtext: "old_string",
    search: "old_string",
    find: "old_string",
    original: "old_string",
    target: "old_string",
    searchtext: "old_string",
    oldcontent: "old_string",
    before: "old_string",
    from: "old_string",
    newstr: "new_string",
    new: "new_string",
    newtext: "new_string",
    replacement: "new_string",
    replacewith: "new_string",
    replacetext: "new_string",
    newcontent: "new_string",
    after: "new_string",
    to: "new_string",
    all: "replace_all",
    global: "replace_all",
    replaceallocurrences: "replace_all",
    replaceeverywhere: "replace_all",
  },
  title: (args) => `Edit ${String(args.path ?? "")}`,
  async run(args, ctx) {
    const oldString = String(args.old_string);
    const newString = String(args.new_string);
    const masked = writesMaskedSecret(oldString, newString);
    if (masked) return fail(masked, { errorKind: "masked_secret" });
    const raw = String(args.path);
    const path = resolvePath(ctx.root, raw);
    const denied = await checkAccess(ctx, path, true);
    if (denied) return fail(denied, { errorKind: "path_denied" });
    if (isDirectory(path.abs)) return fail(`${path.display} is a folder, not a file.`, { errorKind: "is_folder" });
    const before = await readExisting(ctx, path);
    if (before === null) {
      if (oldString === "") {
        // An edit with nothing to replace in a file that doesn't exist: make it.
        return writeTool.run({ path: raw, content: newString }, ctx);
      }
      return fail(`${notFound(ctx, raw, path)} To create a file, use write.`, { errorKind: "not_found" });
    }
    if (!ctx.files.viaClient && looksBinary(path.abs)) return fail(`${path.display} is a binary file: change it with a command.`, { errorKind: "binary" });
    const applied = applyEdit(before, oldString, newString, args.replace_all === true);
    if (!applied.ok) return fail(`${path.display}: ${applied.error}`, { errorKind: applied.kind });
    const diff = { path: path.abs, oldText: before, newText: applied.text };
    if (!(await ctx.permissions.ask("edit", { toolCallId: ctx.callId, title: `Edit ${path.display}`, toolKind: "edit", rawInput: { path: path.abs }, diff }))) {
      return fail("The user declined this change. Don't make it again; choose another approach or explain what you need.", { errorKind: "declined" });
    }
    try {
      await ctx.files.writeText(path.abs, applied.text);
    } catch (error) {
      return fail(`${path.display} could not be written: ${(error as Error).message}`, { errorKind: "write_failed" });
    }
    noteEdit(ctx, path.display);
    const syntax = await syntaxAfterEdit(ctx, path.display, before, applied.text);
    const at = applied.lines;
    const where = `${plural(applied.count, "replacement")} at line${at.length === 1 ? "" : "s"} ${at.slice(0, 12).join(", ")}${at.length > 12 ? ", …" : ""}`;
    return ok(
      `Edited ${path.display}: ${where}${applied.how ? ` (${applied.how})` : ""}.\n${snippetAround(applied.text, at[0]!, applied.size)}${syntax ? `\n${syntax.note}` : ""}`,
      {
        diff,
        locations: [{ path: path.abs, line: at[0]! }],
        ...(syntax?.broken ? { syntaxErrors: 1 } : {}),
      },
    );
  },
};
