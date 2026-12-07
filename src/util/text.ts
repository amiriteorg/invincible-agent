/** Text helpers shared by the tools and the loop: truncation, terminal-output cleanup, line numbering. */

/** CSI and OSC escape sequences, and two-character escapes. */
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
/** Control characters other than tab and line feed (carriage returns and backspaces are handled first). */
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * Terminal output as a person would see it on screen: escape codes removed, a line that a progress bar redrew with
 * `\r` reduced to its last state, backspaces applied, other control characters dropped.
 */
export function cleanTerminalOutput(raw: string): string {
  let text = stripAnsi(raw);
  if (text.includes("\r")) {
    text = text
      .replace(/\r+\n/g, "\n")
      .split("\n")
      .map((line) => {
        if (!line.includes("\r")) return line;
        const parts = line.split("\r");
        for (let i = parts.length - 1; i >= 0; i--) if (parts[i]) return parts[i]!;
        return "";
      })
      .join("\n");
  }
  if (text.includes("\b")) {
    let previous: string;
    do {
      previous = text;
      text = text.replace(/[^\x08\n]\x08/g, "");
    } while (text !== previous);
    text = text.replace(/\x08/g, "");
  }
  return text.replace(CONTROL, "");
}

/** Runs of `min` or more identical lines become one line and a note of how many times it repeated. */
export function collapseRepeatedLines(text: string, min = 4): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    const run = j - i;
    if (run >= min && lines[i]!.trim() !== "") {
      out.push(lines[i]!, `[the line above repeats ${run - 1} more times]`);
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]!);
    }
    i = j;
  }
  return out.join("\n");
}

export const formatInt = (n: number): string => Math.round(n).toLocaleString("en-US");

export const plural = (n: number, word: string, many = `${word}s`): string => `${formatInt(n)} ${n === 1 ? word : many}`;

/** Dollars to the millionth at most, and to the cent at least: $0.50, $0.0033, $0.00125. */
export const formatUsd = (n: number): string => `$${n.toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1")}`;

function countLines(text: string): number {
  let n = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

/**
 * Text cut to at most about `max` characters by keeping its head and its tail, the middle replaced by a note of what
 * was left out and how long the whole was. Cuts fall on line breaks where one is near.
 */
export function truncateMiddle(text: string, max: number, savedTo?: string): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const half = Math.max(1, Math.floor(max / 2));
  let head = text.slice(0, half);
  let tail = text.slice(text.length - half);
  const headBreak = head.lastIndexOf("\n");
  if (headBreak > half * 0.8) head = head.slice(0, headBreak + 1);
  const tailBreak = tail.indexOf("\n");
  if (tailBreak !== -1 && tailBreak < half * 0.2) tail = tail.slice(tailBreak + 1);
  const middle = text.slice(head.length, text.length - tail.length);
  const note = savedTo
    ? `\n[... ${formatInt(middle.length)} characters (${plural(countLines(middle), "line")}) not shown here. The whole output, ${formatInt(text.length)} characters (${plural(countLines(text), "line")}), is in ${savedTo}: read it with read (offset and limit) or search it with grep.]\n`
    : `\n[... ${formatInt(middle.length)} characters (${plural(countLines(middle), "line")}) omitted from the middle; ${formatInt(text.length)} characters in total ...]\n`;
  return { text: head + note + tail, truncated: true };
}

/** Lines numbered as `cat -n` numbers them: the number right-aligned in six columns, a tab, the line. */
export function numberLines(lines: readonly string[], first: number, maxLineChars = 2000): string {
  return lines
    .map((line, i) => {
      const shown = line.length > maxLineChars ? `${line.slice(0, maxLineChars)} [line cut at ${formatInt(maxLineChars)} characters]` : line;
      return `${String(first + i).padStart(6)}\t${shown}`;
    })
    .join("\n");
}

/** A string shown in a message: on one line, at most `max` characters. */
export function preview(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A duration in words: "850 ms", "12.3 s", "4 min 5 s". */
export function formatDuration(ms: number): string {
  // Each unit's cut-off is where rounding would reach the next one: 999.7 ms is 1.0 s, 59.96 s is 1 min.
  if (ms < 999.5) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  // Whole seconds first, then minutes: 239.6 s is 4 min, not 3 min 60 s.
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds ? `${minutes} min ${seconds} s` : `${minutes} min`;
}
