/**
 * Keystrokes for a terminal. In text, a newline is Enter (sent as a terminal sends it, CR) and a key is written
 * in angle brackets: <Enter>, <C-c>, <Up>, <F5>, <M-x>. A list (tmux send-keys style, as Terminus sends) mixes key
 * names and literal text: ["ls -la", "Enter"], ["C-c"].
 */

type Key = string | ((appCursor: boolean) => string);

const cursorKey =
  (final: string): Key =>
  (app) =>
    app ? `\x1bO${final}` : `\x1b[${final}`;

const NAMED: Record<string, Key> = {
  enter: "\r",
  return: "\r",
  ret: "\r",
  cr: "\r",
  kpenter: "\r",
  tab: "\t",
  btab: "\x1b[Z",
  backtab: "\x1b[Z",
  stab: "\x1b[Z",
  shifttab: "\x1b[Z",
  esc: "\x1b",
  escape: "\x1b",
  space: " ",
  spc: " ",
  backspace: "\x7f",
  bspace: "\x7f",
  bs: "\x7f",
  delete: "\x1b[3~",
  del: "\x1b[3~",
  dc: "\x1b[3~",
  insert: "\x1b[2~",
  ins: "\x1b[2~",
  ic: "\x1b[2~",
  home: cursorKey("H"),
  end: cursorKey("F"),
  pageup: "\x1b[5~",
  pgup: "\x1b[5~",
  ppage: "\x1b[5~",
  pagedown: "\x1b[6~",
  pgdn: "\x1b[6~",
  npage: "\x1b[6~",
  up: cursorKey("A"),
  down: cursorKey("B"),
  right: cursorKey("C"),
  left: cursorKey("D"),
  f1: "\x1bOP",
  f2: "\x1bOQ",
  f3: "\x1bOR",
  f4: "\x1bOS",
  f5: "\x1b[15~",
  f6: "\x1b[17~",
  f7: "\x1b[18~",
  f8: "\x1b[19~",
  f9: "\x1b[20~",
  f10: "\x1b[21~",
  f11: "\x1b[23~",
  f12: "\x1b[24~",
  lt: "<",
  gt: ">",
};

/** Ctrl with a letter or one of @ [ \ ] ^ _ ?: the control character it types. */
function ctrl(c: string): string | null {
  const ch = c.toLowerCase();
  if (ch.length !== 1) return null;
  if (ch >= "a" && ch <= "z") return String.fromCharCode(ch.charCodeAt(0) - 96);
  const special: Record<string, string> = { "@": "\x00", " ": "\x00", "[": "\x1b", "\\": "\x1c", "]": "\x1d", "^": "\x1e", _: "\x1f", "?": "\x7f" };
  return special[ch] ?? null;
}

/** A key's name (Enter, C-c, Ctrl+C, ^C, M-x, Alt-Left, F5) as the bytes it sends; null if it isn't one. */
export function keyBytes(name: string, appCursor: boolean): string | null {
  const n = name.trim();
  const named = NAMED[n.toLowerCase().replace(/[\s_-]/g, "")];
  if (named !== undefined) return typeof named === "function" ? named(appCursor) : named;
  let m = /^(?:c|ctrl|control)[-+](.+)$/i.exec(n) ?? /^\^(.)$/.exec(n);
  if (m) return ctrl(m[1]!);
  m = /^(?:m|alt|meta|opt|option)[-+](.+)$/i.exec(n);
  if (m) {
    const rest = keyBytes(m[1]!, appCursor) ?? (m[1]!.length === 1 ? m[1]! : null);
    return rest === null ? null : `\x1b${rest}`;
  }
  return null;
}

/** Text with <Key> names and newlines, as bytes. A <…> that names no key stays as typed (a < b, <div>). */
export function textToBytes(text: string, appCursor: boolean): string {
  return text.replace(/\r\n|\n|<([^<>\s][^<>]{0,15})>/g, (whole, name: string | undefined) => {
    if (name === undefined) return "\r";
    return keyBytes(name, appCursor) ?? whole;
  });
}

/** A tmux send-keys list: each element a key name, or else literal text. */
export function keysToBytes(keys: readonly string[], appCursor: boolean): string {
  return keys.map((k) => keyBytes(k, appCursor) ?? textToBytes(k, appCursor)).join("");
}

/** Keystrokes in words, for a title: control characters shown as their names. */
export function describeInput(text: string): string {
  return text
    .replace(/\r\n|\n/g, "⏎")
    .replace(/[\x00-\x1f]/g, (c) => (c === "\x1b" ? "⎋" : `^${String.fromCharCode(c.charCodeAt(0) + 64)}`));
}
