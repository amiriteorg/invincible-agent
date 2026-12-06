/**
 * A forgiving JSON reader for tool-call arguments as open models write them. Strict JSON is tried first; when that
 * fails, a tolerant parser reads what was meant and says what it had to repair:
 *
 * - trailing, doubled or missing commas; `=` for `:`;
 * - single-quoted strings, unquoted keys, Python's True/False/None;
 * - raw newlines, tabs and other control characters inside strings, and escapes JSON doesn't have (`\d` stays `\d`);
 * - an unescaped `"` inside a string, when what follows it shows it can't be the end;
 * - `//` and `/* *\/` comments, a markdown code fence around the whole, text before or after the value;
 * - truncation: an object or array that was never closed is closed. A string that was never closed is reported as
 *   `endedInString`, since its content is probably incomplete (a file cut off half way), and the caller refuses it.
 * - double encoding: a JSON string whose content is itself a JSON object.
 */

export interface LooseJson {
  value: unknown;
  /** What was repaired, in words, each once (empty for strict JSON). */
  repairs: string[];
  /** The input ended before the value did. */
  truncated: boolean;
  /** It ended inside a string, so that string is probably incomplete. */
  endedInString: boolean;
}

export class LooseJsonError extends Error {}

const MAX_DEPTH = 200;

export function parseLooseJson(input: string): LooseJson {
  const repairs: string[] = [];
  let text = input.replace(/^﻿/, "").trim();
  if (text === "") return { value: {}, repairs: ["read empty arguments as {}"], truncated: false, endedInString: false };
  const fence = /^```[\w-]*[ \t]*\n?([\s\S]*?)\n?[ \t]*```$/.exec(text);
  if (fence) {
    text = fence[1]!.trim();
    repairs.push("removed a markdown code fence");
  }
  let strict: unknown;
  let strictOk = false;
  try {
    strict = JSON.parse(text);
    strictOk = true;
  } catch {
    // read it tolerantly below
  }
  if (strictOk) return decoded({ value: strict, repairs, truncated: false, endedInString: false });
  const parser = new LooseParser(text);
  const value = parser.top();
  return decoded({ value, repairs: [...repairs, ...parser.repairs], truncated: parser.truncated, endedInString: parser.endedInString });
}

/** A string that is itself a JSON object or array (arguments encoded twice) is read once more. */
function decoded(result: LooseJson): LooseJson {
  if (typeof result.value !== "string") return result;
  const inner = result.value.trim();
  if (!/^[[{]/.test(inner)) return result;
  try {
    const again = parseLooseJson(inner);
    if (again.value && typeof again.value === "object" && !again.endedInString) {
      return { ...again, repairs: [...result.repairs, "decoded arguments that were a JSON-encoded string", ...again.repairs] };
    }
  } catch {
    // not JSON after all: keep the string
  }
  return result;
}

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";
const WORD = /[A-Za-z_$][\w$.-]*/y;
const KEY_WORD = /[A-Za-z_$][\w$-]*/y;

class LooseParser {
  i = 0;
  truncated = false;
  endedInString = false;
  private readonly found = new Set<string>();
  private depth = 0;
  private readonly s: string;

  constructor(s: string) {
    this.s = s;
  }

  get repairs(): string[] {
    return [...this.found];
  }

  private repair(what: string): void {
    this.found.add(what);
  }

  private eof(): boolean {
    return this.i >= this.s.length;
  }

  private fail(what: string): never {
    const near = this.s.slice(Math.max(0, this.i - 20), this.i + 20).replace(/\s+/g, " ");
    throw new LooseJsonError(`${what} at position ${this.i} (near "${near}")`);
  }

  top(): unknown {
    this.ws();
    const c = this.s[this.i];
    if (c !== "{" && c !== "[") {
      // Text before the value ("arguments: {...}", "Here you go: {...}").
      const at = this.s.slice(this.i).search(/[{[]/);
      if (at > 0) {
        this.i += at;
        this.repair("ignored text before the JSON value");
      }
    }
    const value = this.value();
    this.ws();
    if (!this.eof()) this.repair("ignored text after the JSON value");
    return value;
  }

  /** Whitespace and comments. */
  private ws(): void {
    for (;;) {
      while (!this.eof() && /\s/.test(this.s[this.i]!)) this.i++;
      if (this.s.startsWith("//", this.i)) {
        const end = this.s.indexOf("\n", this.i);
        this.i = end === -1 ? this.s.length : end + 1;
        this.repair("removed comments");
        continue;
      }
      if (this.s.startsWith("/*", this.i)) {
        const end = this.s.indexOf("*/", this.i + 2);
        this.i = end === -1 ? this.s.length : end + 2;
        this.repair("removed comments");
        continue;
      }
      return;
    }
  }

  private value(): unknown {
    this.ws();
    if (this.eof()) {
      this.truncated = true;
      return null;
    }
    if (++this.depth > MAX_DEPTH) this.fail("nested too deeply");
    try {
      const c = this.s[this.i]!;
      if (c === "{") return this.object();
      if (c === "[") return this.array();
      if (c === '"' || c === "'" || c === "`") return this.string(false);
      if (c === "-" || c === "+" || c === "." || isDigit(c)) return this.number();
      return this.word();
    } finally {
      this.depth--;
    }
  }

  private object(): Record<string, unknown> {
    this.i++;
    const out: Record<string, unknown> = {};
    for (;;) {
      this.ws();
      if (this.eof()) {
        this.truncated = true;
        this.repair("closed an object that was never closed");
        return out;
      }
      const c = this.s[this.i]!;
      if (c === "}") {
        this.i++;
        return out;
      }
      if (c === ",") {
        this.i++;
        this.repair("removed an extra comma");
        continue;
      }
      if (c === "]") {
        this.i++;
        this.repair("closed an object with ]");
        return out;
      }
      const key = this.key();
      if (this.endedInString) {
        this.truncated = true;
        return out;
      }
      this.ws();
      if (this.eof()) {
        this.truncated = true;
        this.repair("closed an object that was never closed");
        return out;
      }
      const sep = this.s[this.i]!;
      if (sep === ":") this.i++;
      else if (sep === "=") {
        this.i++;
        this.repair("read = as :");
      } else this.repair("inserted a missing colon");
      const v = this.value();
      out[key] = v;
      if (this.endedInString) return out;
      this.ws();
      if (this.eof()) {
        this.truncated = true;
        this.repair("closed an object that was never closed");
        return out;
      }
      const next = this.s[this.i]!;
      if (next === ",") {
        this.i++;
        this.ws();
        if (this.s[this.i] === "}") this.repair("removed a trailing comma");
        continue;
      }
      if (next === "}") {
        this.i++;
        return out;
      }
      if (next === "]") {
        this.i++;
        this.repair("closed an object with ]");
        return out;
      }
      this.repair("inserted a missing comma");
    }
  }

  private array(): unknown[] {
    this.i++;
    const out: unknown[] = [];
    for (;;) {
      this.ws();
      if (this.eof()) {
        this.truncated = true;
        this.repair("closed an array that was never closed");
        return out;
      }
      const c = this.s[this.i]!;
      if (c === "]") {
        this.i++;
        return out;
      }
      if (c === ",") {
        this.i++;
        this.repair("removed an extra comma");
        continue;
      }
      if (c === "}") {
        this.i++;
        this.repair("closed an array with }");
        return out;
      }
      out.push(this.value());
      if (this.endedInString) return out;
      this.ws();
      if (this.eof()) {
        this.truncated = true;
        this.repair("closed an array that was never closed");
        return out;
      }
      const next = this.s[this.i]!;
      if (next === ",") {
        this.i++;
        this.ws();
        if (this.s[this.i] === "]") this.repair("removed a trailing comma");
        continue;
      }
      if (next === "]") {
        this.i++;
        return out;
      }
      if (next === "}") {
        this.i++;
        this.repair("closed an array with }");
        return out;
      }
      this.repair("inserted a missing comma");
    }
  }

  private key(): string {
    const c = this.s[this.i]!;
    if (c === '"' || c === "'" || c === "`") return this.string(true);
    KEY_WORD.lastIndex = this.i;
    const m = KEY_WORD.exec(this.s);
    if (!m) this.fail(`unexpected character ${JSON.stringify(c)} where a key was expected`);
    this.i += m[0].length;
    this.repair("quoted unquoted keys");
    return m[0];
  }

  /**
   * A quoted string. A quote that matches the opening one ends it only if what follows can follow a string here
   * (for a key, a colon; for a value, a comma, a closing bracket, the end, or a line break before the next key):
   * otherwise it was meant literally and the model forgot to escape it.
   */
  private string(isKey: boolean): string {
    const quote = this.s[this.i++]!;
    if (quote === "'") this.repair("read single-quoted strings");
    if (quote === "`") this.repair("read backtick-quoted strings");
    let out = "";
    while (this.i < this.s.length) {
      const c = this.s[this.i++]!;
      if (c === quote) {
        if (this.endsString(isKey)) return out;
        this.repair("kept an unescaped quote inside a string");
        out += c;
        continue;
      }
      if (c === "\\") {
        if (this.i >= this.s.length) break;
        const e = this.s[this.i++]!;
        switch (e) {
          case '"':
          case "'":
          case "`":
          case "\\":
          case "/":
            out += e;
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "u": {
            const hex = this.s.slice(this.i, this.i + 4);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16));
              this.i += 4;
            } else {
              out += "\\u";
              this.repair("kept escapes JSON doesn't have");
            }
            break;
          }
          case "\n":
            out += "\n";
            this.repair("kept escapes JSON doesn't have");
            break;
          default:
            out += `\\${e}`;
            this.repair("kept escapes JSON doesn't have");
        }
        continue;
      }
      if (c < " ") this.repair("kept raw control characters (newlines, tabs) inside strings");
      out += c;
    }
    this.truncated = true;
    this.endedInString = true;
    return out;
  }

  private endsString(isKey: boolean): boolean {
    let j = this.i;
    let sawBreak = false;
    while (j < this.s.length && /\s/.test(this.s[j]!)) {
      if (this.s[j] === "\n") sawBreak = true;
      j++;
    }
    if (j >= this.s.length) return true;
    const next = this.s[j]!;
    if (isKey) return next === ":" || next === "=";
    if (next === "," || next === "}" || next === "]") return true;
    // A line break and then what looks like the next key: a missing comma, not a quote inside the string.
    return sawBreak && (next === '"' || next === "'");
  }

  private number(): number {
    const m = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
    m.lastIndex = this.i;
    const found = m.exec(this.s);
    if (!found) this.fail("unexpected character in a number");
    let text = found[0];
    this.i += text.length;
    if (text.startsWith("+")) {
      text = text.slice(1);
      this.repair("read numbers JSON doesn't allow");
    }
    if (/^-?\./.test(text) || /\.$/.test(text)) this.repair("read numbers JSON doesn't allow");
    const n = Number(text);
    if (!Number.isFinite(n)) this.fail("unreadable number");
    return n;
  }

  private word(): unknown {
    WORD.lastIndex = this.i;
    const m = WORD.exec(this.s);
    if (!m) this.fail(`unexpected character ${JSON.stringify(this.s[this.i])}`);
    const w = m[0];
    this.i += w.length;
    switch (w) {
      case "true":
        return true;
      case "false":
        return false;
      case "null":
        return null;
      case "True":
        this.repair("read Python's True/False/None");
        return true;
      case "False":
        this.repair("read Python's True/False/None");
        return false;
      case "None":
        this.repair("read Python's True/False/None");
        return null;
      case "undefined":
      case "NaN":
      case "Infinity":
        this.repair(`read ${w} as null`);
        return null;
      default:
        this.repair("read an unquoted word as a string");
        return w;
    }
  }
}
