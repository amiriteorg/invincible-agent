/**
 * Shell commands graded for approval. `readsOnly`: a command that can only read, which accept-edits mode runs without
 * asking, given `insideRoot` too (what it reads is inside the working directory). Unlike `looksOnly` (bash.ts), which
 * judges whether the work was checked, this is a security check: anything it can't follow (a substitution, a
 * variable, a redirection to a file, an expansion that may leave the folder, a program it doesn't know) makes a
 * command ask.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";

/** A word as the shell reads it: its text (quotes removed), and the same with each quoted character as "_". */
export interface ShellWord {
  text: string;
  /** What the shell may still expand: a glob, a brace, a leading ~, unquoted. */
  bare: string;
}

/** A command line as the shell would split it, far enough to judge it. */
export interface ShellLine {
  /** Each simple command's words, quotes removed, redirections left out; those inside $(…) and `…` too. */
  commands: string[][];
  /** The same words with their quoted characters as "_" (see ShellWord.bare). */
  bare: string[][];
  /** Files read with `<`. */
  inputs: ShellWord[];
  /** Output to a file: `>`, `>>`, `>|`, `<>`, `&>`, `>&file`; not to /dev/null or another descriptor. */
  writes: boolean;
  /** A command or process substitution, $(…), `…`, <(…), >(…), here or in a heredoc that expands. */
  substitutes: boolean;
  /** A variable expanded outside single quotes ($HOME, ${x}), here or in a heredoc: its value isn't known here. */
  expands: boolean;
  /** A command sent to the background with a lone `&`. */
  background: boolean;
  /** A quote left open. */
  unclosed: boolean;
}

/** Reads a heredoc's delimiter at `i` (after `<<` or `<<-`): its word, quotes removed, whether it had any, and its end. */
function delimiter(command: string, i: number): { tag: string; quoted: boolean; end: number } {
  let j = i;
  while (command[j] === " " || command[j] === "\t") j++;
  let tag = "";
  let quoted = false;
  for (; j < command.length && !/[\s;&|<>()]/.test(command[j]!); j++) {
    const c = command[j]!;
    if (c === "'" || c === '"') {
      const close = command.indexOf(c, j + 1);
      if (close < 0) break;
      tag += command.slice(j + 1, close);
      quoted = true;
      j = close;
    } else if (c === "\\") quoted = true;
    else tag += c;
  }
  return { tag, quoted, end: j - 1 };
}

/** Splits a command line into its simple commands, noting what a reader can't do. */
export function readLine(command: string): ShellLine {
  const line: ShellLine = { commands: [], bare: [], inputs: [], writes: false, substitutes: false, expands: false, background: false, unclosed: false };
  let words: ShellWord[] = [];
  // Set in the closures below, so declared without narrowing to its first value.
  let word = null as ShellWord | null;
  /** What the next word is the target of: output to a file, a descriptor to duplicate, a file to read, or a string. */
  let target: "out" | "dup" | "in" | "string" | null = null;
  const heredocs: { tag: string; quoted: boolean; strip: boolean }[] = [];
  const add = (text: string, quoted: boolean): void => {
    word ??= { text: "", bare: "" };
    word.text += text;
    word.bare += quoted ? "_".repeat(text.length) : text;
  };
  const endWord = (): void => {
    if (word === null) return;
    if (target === "out" && word.text !== "/dev/null") line.writes = true;
    else if (target === "dup" && !/^(\d+-?|-)$/.test(word.text)) line.writes = true;
    else if (target === "in") line.inputs.push(word);
    else if (target === null) words.push(word);
    target = null;
    word = null;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length) {
      line.commands.push(words.map((w) => w.text));
      line.bare.push(words.map((w) => w.bare));
    }
    words = [];
  };
  /** Past the newline at `i`: the bodies of the heredocs started on that line, to their delimiters. */
  const skipHeredocs = (i: number): number => {
    for (const { tag, quoted, strip } of heredocs) {
      for (;;) {
        const end = command.indexOf("\n", i + 1);
        const text = command.slice(i + 1, end < 0 ? command.length : end);
        i = end < 0 ? command.length : end;
        if ((strip ? text.replace(/^\t+/, "") : text) === tag || end < 0) break;
        // An unquoted delimiter: the body is expanded, substitutions run.
        if (!quoted && /`|\$\(/.test(text)) line.substitutes = true;
        else if (!quoted && text.includes("$")) line.expands = true;
      }
    }
    heredocs.length = 0;
    return i;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) {
        line.unclosed = true;
        add(command.slice(i + 1), true);
        break;
      }
      add(command.slice(i + 1, close), true);
      i = close;
    } else if (c === '"') {
      let text = "";
      // In double quotes, $ and ` still expand: they stay bare.
      let bare = "";
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        const d = command[j]!;
        if (d === "\\" && j + 1 < command.length && '"\\$`\n'.includes(command[j + 1]!)) {
          text += command[++j];
          bare += "_";
          continue;
        }
        if (d === "`" || (d === "$" && command[j + 1] === "(")) line.substitutes = true;
        else if (d === "$") line.expands = true;
        text += d;
        bare += d === "$" || d === "`" ? d : "_";
      }
      if (j >= command.length) line.unclosed = true;
      word ??= { text: "", bare: "" };
      word.text += text;
      word.bare += bare;
      i = j;
    } else if (c === "\\") {
      if (next !== undefined && next !== "\n") add(next, true);
      i++;
    } else if (c === "#" && word === null) {
      // A comment, to the end of the line.
      const end = command.indexOf("\n", i);
      i = (end < 0 ? command.length : end) - 1;
    } else if (c === "$" && next === "(") {
      line.substitutes = true;
      endCommand();
      i++;
    } else if (c === "$") {
      line.expands = true;
      add(c, false);
    } else if (c === "`") {
      line.substitutes = true;
      endCommand();
    } else if ((c === "<" || c === ">") && next === "(") {
      line.substitutes = true;
      endCommand();
      i++;
    } else if (c === "(" || c === ")" || c === ";") {
      endCommand();
    } else if (c === "\n") {
      endCommand();
      if (heredocs.length) i = skipHeredocs(i);
    } else if (c === "|") {
      endCommand();
      if (next === "|" || next === "&") i++;
    } else if (c === "&") {
      if (next === "&") {
        endCommand();
        i++;
      } else if (next === ">") {
        endWord();
        target = "out";
        i += command[i + 2] === ">" ? 2 : 1;
      } else {
        line.background = true;
        endCommand();
      }
    } else if (c === ">" || c === "<") {
      // A number just before it (2>, 0<) is the descriptor, not a word.
      if (word !== null && /^\d+$/.test(word.bare)) word = null;
      else endWord();
      if (c === ">") {
        if (next === "&") {
          target = "dup";
          i++;
        } else {
          target = "out";
          if (next === ">" || next === "|") i++;
        }
      } else if (next === "<" && command[i + 2] === "<") {
        target = "string";
        i += 2;
      } else if (next === "<") {
        const strip = command[i + 2] === "-";
        const { tag, quoted, end } = delimiter(command, i + (strip ? 3 : 2));
        heredocs.push({ tag, quoted, strip });
        i = end;
      } else if (next === "&") {
        target = "dup";
        i++;
      } else if (next === ">") {
        target = "out";
        i++;
      } else target = "in";
    } else if (c === " " || c === "\t") {
      endWord();
    } else add(c, false);
  }
  endCommand();
  return line;
}

/** Programs that only read and print, and what in their arguments would make them write, run or reveal more. */
const READERS: Record<string, ((args: string[]) => boolean) | true> = {
  ls: true,
  cat: true,
  head: true,
  tail: true,
  wc: true,
  grep: true,
  egrep: true,
  fgrep: true,
  // --pre and --hostname-bin run a program.
  rg: (args) => !args.some((a) => a.startsWith("--pre") || a.startsWith("--hostname-bin")),
  find: (args) => !args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(a)),
  // -o writes the listing to a file; -R writes one into each folder.
  tree: (args) => !args.some((a) => a === "-o" || a === "-R"),
  file: (args) => !args.some((a) => /^-[a-zA-Z]*C/.test(a) || a === "--compile"),
  stat: true,
  which: true,
  type: true,
  whereis: true,
  du: true,
  df: true,
  pwd: true,
  echo: true,
  printf: true,
  true: true,
  date: (args) => !args.some((a) => /^-[a-zA-Z]*s/.test(a) || a.startsWith("--set")),
  id: true,
  whoami: true,
  uname: true,
  sort: (args) => !args.some((a) => /^-[a-zA-Z]*o/.test(a) || a.startsWith("--output") || a.startsWith("--compress-program")),
  // A second file named is the output.
  uniq: (args) => args.filter((a) => !a.startsWith("-")).length <= 1,
  xxd: (args) => args.filter((a) => !a.startsWith("-")).length <= 1,
  cut: true,
  tr: true,
  nl: true,
  diff: true,
  cmp: true,
  od: true,
  hexdump: true,
  // env and $ENV give the environment, as printenv would; import and include read other files.
  jq: (args) => !args.some((a) => /\benv\b|\$ENV|\bimport\b|\binclude\b/.test(a)),
  basename: true,
  dirname: true,
  realpath: true,
  readlink: true,
  column: true,
  cd: true,
};

/** Programs that read no file: their arguments aren't paths. */
const NO_FILES = new Set(["echo", "printf", "true", "pwd", "id", "whoami", "uname", "basename", "dirname", "which", "type", "whereis"]);

/**
 * Whether a command can only read: each of its commands is a known reader, with no argument that makes it write or
 * run something, and nothing else on the line (a substitution, a variable, output to a file, a background job).
 */
export function readsOnly(command: string): boolean {
  const line = readLine(command);
  if (!line.commands.length || line.writes || line.substitutes || line.expands || line.background || line.unclosed) return false;
  return line.commands.every(([program, ...args]) => {
    const rule = Object.hasOwn(READERS, program!) ? READERS[program!] : undefined;
    return rule === true || (rule !== undefined && rule(args));
  });
}

/** Whether a path, from `cwd`, resolves inside `root` (real), links followed as far as it exists. */
function pathInside({ text, bare }: ShellWord, cwd: string, root: string): boolean {
  // A ".." segment, a brace the shell would expand ({..,x}, {a..b}), a variable or a substitution: not judged.
  if (text.split("/").includes("..") || /\{[^}]*(,|\.\.)/.test(bare) || /[$`]/.test(bare)) return false;
  let path = text;
  if (bare.startsWith("~")) {
    if (text !== "~" && !text.startsWith("~/")) return false;
    path = homedir() + text.slice(1);
  }
  // A glob in a segment that starts with "." or "[" may match "..".
  if (/(^|\/)[.[][^/]*[*?[]/.test(bare)) return false;
  // A glob: the folder it lists, the part before it up to a "/" (in `path`, ~ may have grown into the home folder).
  const glob = bare.search(/[*?[]/);
  if (glob >= 0) {
    const before = path.slice(0, glob + path.length - text.length);
    path = before.slice(0, before.lastIndexOf("/") + 1) || ".";
  }
  let existing = resolve(cwd, path);
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  let real: string;
  try {
    real = realpathSync(existing);
  } catch {
    return false;
  }
  return real === root || real.startsWith(root + sep);
}

/** Whether an argument names only paths inside `root` from `cwd`: itself, or an option's value (--file=…, -f/…). */
function argInside(word: ShellWord, cwd: string, root: string): boolean {
  const { text } = word;
  if (text === "-" || text === "--") return true;
  if (!text.startsWith("-")) return pathInside(word, cwd, root);
  // An option's value: after "=", or from where a path starts (-f/x, -I~/inc, -f../x).
  const at = text.includes("=") ? text.indexOf("=") + 1 : text.search(/[/~]|\.\./);
  return at < 0 || pathInside({ text: text.slice(at), bare: word.bare.slice(at) }, cwd, root);
}

/**
 * Whether every path a command names resolves inside `root`, from `cwd` (which must be inside it too): its arguments,
 * the files it reads with `<`, and the values of its options (--file=…, -f/…). A `cd` along the line is followed, and
 * a path must be inside from every folder the line may be in by then (a `cd` may fail, or be in a subshell): `cwd`,
 * and each one a `cd` before it names. A `cd` with no folder, to the last one, or to one it can't judge, isn't inside.
 */
export function insideRoot(command: string, cwd: string, rootPath: string): boolean {
  let root: string;
  try {
    root = realpathSync(rootPath);
  } catch {
    return false;
  }
  if (!pathInside({ text: ".", bare: "." }, cwd, root)) return false;
  const line = readLine(command);
  // The files read with `<` aren't tied to their command here: judged from `cwd` only, so not after a `cd`.
  if (line.inputs.length && line.commands.some(([program]) => program === "cd")) return false;
  if (!line.inputs.every((input) => pathInside(input, cwd, root))) return false;
  let dirs = [cwd];
  return line.commands.every(([program, ...args], k) => {
    const words = args.map((text, n) => ({ text, bare: line.bare[k]![n + 1]! }));
    if (program === "cd") {
      const target = words.find((w) => !w.text.startsWith("-"));
      if (!target || /[*?[]/.test(target.bare) || !dirs.every((dir) => pathInside(target, dir, root))) return false;
      const path = target.bare.startsWith("~") ? homedir() + target.text.slice(1) : target.text;
      dirs = [...new Set([...dirs, ...dirs.map((dir) => resolve(dir, path))])];
      return dirs.length <= 64;
    }
    if (NO_FILES.has(program!)) return true;
    return words.every((word) => dirs.every((dir) => argInside(word, dir, root)));
  });
}
