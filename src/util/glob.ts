/**
 * Glob patterns as ripgrep reads them, for the search fallback when ripgrep isn't installed: `*` within a path
 * segment, `**` across segments, `?`, `[abc]`/`[!abc]`, `{a,b}`. A pattern without a `/` matches a file's name at
 * any depth (`*.ts`); one with a `/` matches the path from the search root (`src/**\/*.ts`).
 */

function escapeRegExp(c: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(c) ? `\\${c}` : c;
}

function translate(pattern: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        const atStart = i === 0 || pattern[i - 1] === "/";
        const slashAfter = pattern[i + 2] === "/";
        if (atStart && slashAfter) {
          out += "(?:[^/]*/)*";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end === -1) out += "\\[";
      else {
        let body = pattern.slice(i + 1, end);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        out += `[${body.replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else if (c === "{") {
      depth++;
      out += "(?:";
    } else if (c === "}" && depth > 0) {
      depth--;
      out += ")";
    } else if (c === "," && depth > 0) out += "|";
    else if (c === "\\" && i + 1 < pattern.length) {
      out += escapeRegExp(pattern[i + 1]!);
      i++;
    } else out += escapeRegExp(c);
  }
  while (depth-- > 0) out += ")";
  return out;
}

export function globToRegExp(pattern: string): RegExp {
  let p = pattern.trim().replace(/\\/g, "/");
  if (p.startsWith("./")) p = p.slice(2);
  const anchored = p.includes("/");
  if (p.startsWith("/")) p = p.slice(1);
  if (p.endsWith("/")) p += "**";
  const body = translate(p);
  return new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`);
}

/** Whether a path relative to the search root (with `/` separators) matches. */
export function matchesGlob(relativePath: string, pattern: string | RegExp): boolean {
  const re = typeof pattern === "string" ? globToRegExp(pattern) : pattern;
  return re.test(relativePath);
}
