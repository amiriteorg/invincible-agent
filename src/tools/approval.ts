/**
 * Shell commands graded for approval. `readsOnly`: a command that can only read, which accept-edits mode runs without
 * asking, given `insideRoot` too (what it reads is inside the working directory). Unlike `looksOnly` (bash.ts), which
 * judges whether the work was checked, this is a security check: anything it can't follow (a substitution, a
 * variable, a redirection to a file, an expansion that may leave the folder, a program it doesn't know) makes a
 * command ask.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";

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
  /** For each command: a substitution cut it, so its words, and what it acts on, aren't all known. */
  dynamic: boolean[];
  /** Files read with `<`. */
  inputs: ShellWord[];
  /** The bodies of its heredocs. */
  heredocs: string[];
  /** The command lines of its substitutions in double quotes ("$(…)", "`…`"); those outside quotes are in `commands`. */
  scripts: string[];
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

/** The index of the ")" that closes the "(" at `open`, quoted text and nested parentheses skipped over; -1 if none. */
function closing(command: string, open: number): number {
  let depth = 0;
  for (let i = open; i < command.length; i++) {
    const c = command[i]!;
    if (c === "\\") i++;
    else if (c === "'" || c === '"') {
      const end = command.indexOf(c, i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Splits a command line into its simple commands, noting what a reader can't do. */
export function readLine(command: string): ShellLine {
  const line: ShellLine = {
    commands: [],
    bare: [],
    dynamic: [],
    inputs: [],
    heredocs: [],
    scripts: [],
    writes: false,
    substitutes: false,
    expands: false,
    background: false,
    unclosed: false,
  };
  let words: ShellWord[] = [];
  /** A substitution cut the command being read. */
  let cut = false;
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
      line.dynamic.push(cut);
    }
    words = [];
    cut = false;
  };
  /** A substitution starts: the command so far ends there, cut. */
  const substitution = (): void => {
    line.substitutes = true;
    if (words.length || word !== null) cut = true;
    endCommand();
  };
  /** Past the newline at `i`: the bodies of the heredocs started on that line, to their delimiters. */
  const skipHeredocs = (i: number): number => {
    for (const { tag, quoted, strip } of heredocs) {
      const body: string[] = [];
      for (;;) {
        const end = command.indexOf("\n", i + 1);
        const text = command.slice(i + 1, end < 0 ? command.length : end);
        i = end < 0 ? command.length : end;
        if ((strip ? text.replace(/^\t+/, "") : text) === tag || end < 0) break;
        body.push(text);
        // An unquoted delimiter: the body is expanded, substitutions run.
        if (!quoted && /`|\$\(/.test(text)) line.substitutes = true;
        else if (!quoted && text.includes("$")) line.expands = true;
      }
      line.heredocs.push(body.join("\n"));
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
        // A substitution in double quotes ("$(…)", "`…`"): its commands run, so they are read too (line.scripts).
        if ((d === "$" && command[j + 1] === "(") || d === "`") {
          line.substitutes = true;
          let end: number;
          if (d === "$") end = closing(command, j + 1);
          else for (end = j + 1; end < command.length && command[end] !== "`"; end += command[end] === "\\" ? 2 : 1);
          if (end < 0 || end >= command.length) {
            line.unclosed = true;
            end = command.length - 1;
          }
          line.scripts.push(command.slice(j + (d === "$" ? 2 : 1), end));
          text += command.slice(j, end + 1);
          bare += d + "_".repeat(end - j);
          j = end;
          continue;
        }
        if (d === "$") line.expands = true;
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
      substitution();
      i++;
    } else if (c === "$") {
      line.expands = true;
      add(c, false);
    } else if (c === "`") {
      substitution();
    } else if ((c === "<" || c === ">") && next === "(") {
      substitution();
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

/**
 * Where a path, from `cwd`, resolves, links followed as far as it exists: inside `root` (real), `root` itself, or
 * outside it, as also when it can't be judged. A glob is judged by the folder it lists: what it matches is inside it.
 */
function placeOf({ text, bare }: ShellWord, cwd: string, root: string): "inside" | "root" | "outside" {
  // A ".." segment, a brace the shell would expand ({..,x}, {a..b}), a variable or a substitution: not judged.
  if (text.split("/").includes("..") || /\{[^}]*(,|\.\.)/.test(bare) || /[$`]/.test(bare)) return "outside";
  let path = text;
  if (bare.startsWith("~")) {
    if (text !== "~" && !text.startsWith("~/")) return "outside";
    path = homedir() + text.slice(1);
  }
  // A glob in a segment that starts with "." or "[" may match "..".
  if (/(^|\/)[.[][^/]*[*?[]/.test(bare)) return "outside";
  // A glob: the folder it lists, the part before it up to a "/" (in `path`, ~ may have grown into the home folder).
  const glob = bare.search(/[*?[]/);
  if (glob >= 0) {
    const before = path.slice(0, glob + path.length - text.length);
    path = before.slice(0, before.lastIndexOf("/") + 1) || ".";
  }
  const abs = resolve(cwd, path);
  let existing = abs;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  let real: string;
  try {
    real = realpathSync(existing);
  } catch {
    return "outside";
  }
  if (real !== root && !real.startsWith(root + sep)) return "outside";
  return glob < 0 && existing === abs && real === root ? "root" : "inside";
}

/** Whether a path, from `cwd`, resolves inside `root` (real) or to it, links followed as far as it exists. */
const pathInside = (word: ShellWord, cwd: string, root: string): boolean => placeOf(word, cwd, root) !== "outside";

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

/** Programs that run the command after them, and which of their options take a value (the next word). */
const WRAPPERS: Record<string, readonly string[]> = {
  sudo: [
    "-u",
    "-g",
    "-h",
    "-p",
    "-C",
    "-D",
    "-r",
    "-t",
    "-U",
    "-T",
    "--user",
    "--group",
    "--host",
    "--prompt",
    "--close-from",
    "--chdir",
    "--role",
    "--type",
    "--other-user",
    "--command-timeout",
  ],
  doas: ["-u", "-C"],
  env: ["-u", "-C", "-S", "--unset", "--chdir", "--split-string"],
  command: [],
  builtin: [],
  exec: ["-a"],
  nohup: [],
  nice: ["-n", "--adjustment"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"],
  ionice: ["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"],
  xargs: [
    "-a",
    "-d",
    "-E",
    "-I",
    "-L",
    "-n",
    "-P",
    "-s",
    "--arg-file",
    "--delimiter",
    "--eof",
    "--replace",
    "--max-lines",
    "--max-args",
    "--max-procs",
    "--max-chars",
    "--process-slot-var",
  ],
  watch: ["-n", "--interval"],
  time: ["-f", "-o", "--format", "--output"],
};
/** Words that start a command without being it. */
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}"]);
/** git's own options before its subcommand that take a value. */
const GIT_VALUES = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);

/** A word with nothing quoted. */
const plain = (text: string): ShellWord => ({ text, bare: text });

/** `word` with each {} in it made a path under `start`: what find -exec passes in its place. */
function under(word: ShellWord, start: ShellWord): ShellWord {
  const [first, ...rest] = word.text.split("{}");
  let text = first!;
  let bare = word.bare.slice(0, first!.length);
  let at = first!.length; // where the original word is up to
  for (const part of rest) {
    at += 2;
    text += `${start.text}/{}${part}`;
    bare += `${start.bare}/{}${word.bare.slice(at, at + part.length)}`;
    at += part.length;
  }
  return { text, bare };
}

/**
 * The command words run: assignments, reserved words and wrappers taken off, the program's folder too, git's own
 * options. `seen.xargs` is set when xargs is one of the wrappers.
 */
function unwrap(words: readonly ShellWord[], seen?: { xargs: boolean; program?: string }): ShellWord[] {
  let w = [...words];
  for (let guard = 0; guard < 20 && w.length; guard++) {
    const first = w[0]!.text;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first) || RESERVED.has(first)) {
      w = w.slice(1);
      continue;
    }
    const name = first.slice(first.lastIndexOf("/") + 1);
    if (!Object.hasOwn(WRAPPERS, name)) {
      if (seen) seen.program = first;
      w = [plain(name), ...w.slice(1)];
      break;
    }
    const values = WRAPPERS[name]!;
    if (name === "xargs" && seen) seen.xargs = true;
    let i = 1;
    for (; i < w.length; i++) {
      const arg = w[i]!.text;
      if (arg === "--") {
        i++;
        break;
      }
      if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue;
      if (!arg.startsWith("-") || arg === "-") break;
      if (values.includes(arg)) i++;
    }
    // timeout's duration comes before its command.
    if (name === "timeout") i++;
    w = w.slice(i);
  }
  if (w[0]?.text !== "git") return w;
  let i = 1;
  while (i < w.length && w[i]!.text.startsWith("-")) i += GIT_VALUES.has(w[i]!.text) ? 2 : 1;
  return [w[0], ...w.slice(i)];
}

/** A command a command line runs (commandsIn): its words, unwrapped, and whether what it acts on is known. */
export interface RunCommand {
  words: ShellWord[];
  /**
   * What it acts on isn't all known: a substitution cut it, xargs gives it operands from its input, or find runs it
   * with -execdir, -ok or -okdir.
   */
  dynamic: boolean;
  /** The program as written, its folder kept (./run.sh), where `words` names it by its file name alone. */
  program?: string;
}

/**
 * Every command a command line runs, unwrapped: those it runs itself, those of its substitutions (in double quotes
 * too), and, three levels deep at most, those of a script given to a shell (sh -c '…', a heredoc fed to one), to
 * eval, or to find -exec (its {} a path under each of find's starting points). In the order the line runs them.
 */
export function commandsIn(command: string, depth = 0): RunCommand[] {
  const line = readLine(command);
  const found: RunCommand[] = [];
  const visit = (words: readonly ShellWord[], cut: boolean): void => {
    const seen: { xargs: boolean; program?: string } = { xargs: false };
    const w = unwrap(words, seen);
    if (!w.length) return;
    const dynamic = cut || seen.xargs;
    found.push({ words: w, dynamic, ...(seen.program !== undefined && seen.program !== w[0]!.text ? { program: seen.program } : {}) });
    if (depth >= 3) return;
    const [name, ...args] = w.map((x) => x.text);
    if (SHELLS.has(name!)) {
      const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
      if (c >= 0 && args[c + 1] !== undefined) found.push(...commandsIn(args[c + 1]!, depth + 1));
    } else if (name === "eval") {
      found.push(...commandsIn(args.join(" "), depth + 1));
    } else if (name === "find") {
      const starts = findStarts(w.slice(1));
      args.forEach((arg, i) => {
        const exec = /^-(exec|ok)(dir)?$/.exec(arg);
        if (!exec) return;
        const end = args.findIndex((a, j) => j > i && (a === ";" || a === "+"));
        const run = w.slice(i + 2, end < 0 ? undefined : end + 1);
        // -execdir and -okdir run it in each found file's folder, which isn't followed here; -ok and -okdir, on an
        // answer read from the input, which isn't seen.
        if (exec[1] === "ok" || exec[2]) visit(run, true);
        else
          for (const start of starts)
            visit(
              run.map((word) => under(word, start)),
              dynamic,
            );
      });
    }
  };
  line.commands.forEach((texts, k) => {
    visit(
      texts.map((text, n) => ({ text, bare: line.bare[k]![n]! })),
      line.dynamic[k]!,
    );
  });
  if (depth < 3) {
    for (const script of line.scripts) found.push(...commandsIn(script, depth + 1));
    if (line.commands.some((texts) => SHELLS.has(unwrap(texts.map(plain))[0]?.text ?? ""))) {
      for (const body of line.heredocs) found.push(...commandsIn(body, depth + 1));
    }
  }
  return found;
}

/**
 * The rule (INVINCIBLE_AGENT_BLOCK) a command line breaks, or null: a rule's words are a command's first words, as
 * commandsIn finds them ("git push" blocks `sudo git -C x push`, not `git log --grep push`). A guard against
 * mistakes, not a sandbox: a script written to a file, or a command built at run time, gets past it.
 */
export function blockedBy(command: string, rules: readonly (readonly string[])[]): string | null {
  if (!rules.length) return null;
  for (const { words } of commandsIn(command)) {
    for (const rule of rules) if (rule.length <= words.length && rule.every((word, i) => words[i]!.text === word)) return rule.join(" ");
  }
  return null;
}

/** A short option cluster (-xdf) or a long option (--force) among `args`. */
const hasFlag = (args: readonly string[], short: string, long?: string): boolean =>
  args.some((a) => (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes(short)) || (long !== undefined && a === long));

/** What a destructive command destroys, and whether it reaches past the session's own tree. */
export interface Destruction {
  /** In a few words: "rm -r", "git push --force". */
  what: string;
  /** Past the session's folder: a remote's history, a path outside the folder (or the folder itself), a disk, the machine. */
  beyond: boolean;
  /**
   * The repository's own history rewritten or pruned (filter-branch, reflog expire, gc --prune=now, …): once old commits
   * are pruned they can't be got back. Asked about in every ACP mode; refused once in a run with no one to ask.
   */
  history?: true;
}

/** What a git command destroys that can't be got back, or null: in the session's own tree, but for a remote's history. */
function gitDanger([sub, ...args]: readonly string[]): Destruction | null {
  const tree = (what: string): Destruction => ({ what, beyond: false });
  const history = (what: string): Destruction => ({ what, beyond: false, history: true });
  const dryRun = hasFlag(args, "n", "--dry-run");
  switch (sub) {
    case "filter-branch":
      return history("git filter-branch");
    case "filter-repo":
      return args.includes("--dry-run") ? null : history("git filter-repo");
    case "reflog":
      return (args[0] === "expire" || args[0] === "delete") && !dryRun ? history(`git reflog ${args[0]}`) : null;
    case "gc": {
      // Unreachable objects pruned now, not after the usual two weeks.
      const prune = args.find((a) => a === "--prune=now" || a === "--prune=all");
      return prune ? history(`git gc ${prune}`) : null;
    }
    case "prune":
      return dryRun ? null : history("git prune");
    case "update-ref":
      return hasFlag(args, "d") ? history("git update-ref -d") : null;
    case "reset":
      return args.includes("--hard") ? tree("git reset --hard") : null;
    case "clean":
      return hasFlag(args, "f", "--force") ? tree("git clean -f") : null;
    case "checkout":
      if (args.includes("--")) return tree("git checkout --");
      if (args.includes(".")) return tree("git checkout .");
      return hasFlag(args, "f", "--force") ? tree("git checkout --force") : null;
    case "restore": {
      // Only the index (--staged): the files are left as they are.
      const staged = hasFlag(args, "S", "--staged");
      const worktree = hasFlag(args, "W", "--worktree");
      return !staged || worktree ? tree("git restore") : null;
    }
    case "stash":
      return args[0] === "drop" || args[0] === "clear" ? tree(`git stash ${args[0]}`) : null;
    case "branch":
      return hasFlag(args, "D") || ((hasFlag(args, "d") || args.includes("--delete")) && hasFlag(args, "f", "--force")) ? tree("git branch -D") : null;
    case "push":
      if (hasFlag(args, "d", "--delete") || args.some((a) => a.startsWith(":"))) return { what: "git push --delete", beyond: true };
      return hasFlag(args, "f") || args.some((a) => /^--(force|mirror)/.test(a) || a.startsWith("+")) ? { what: "git push --force", beyond: true } : null;
    default:
      return null;
  }
}

/** Programs that wipe a disk or stop the machine: past the session's tree whatever their arguments. */
const MACHINE = new Set(["shred", "wipefs", "fdisk", "sfdisk", "parted", "shutdown", "reboot", "halt", "poweroff"]);
/** systemctl's commands that stop, restart or suspend the machine. */
const POWER = new Set(["reboot", "soft-reboot", "poweroff", "halt", "kexec", "suspend", "hibernate", "hybrid-sleep", "suspend-then-hibernate"]);

/** A device dd may write to: not /dev/null, a terminal or a standard stream. */
const device = (path: string): boolean => path.startsWith("/dev/") && !/^\/dev\/(null|zero|tty\w*|std(in|out|err)|fd\/\d+)$/.test(path);

/** The operands among a command's arguments: what isn't an option, and all after "--". */
function operands(words: readonly ShellWord[]): ShellWord[] {
  const found: ShellWord[] = [];
  let options = true;
  for (const w of words) {
    if (options && w.text === "--") options = false;
    else if (!options || !w.text.startsWith("-") || w.text === "-") found.push(w);
  }
  return found;
}

/** find's starting points: after its own options (-H, -L, -P, -O3, -D x), before its expression; none, ".". */
function findStarts(words: readonly ShellWord[]): ShellWord[] {
  let i = 0;
  while (i < words.length && /^-([HLP]|O\d*|D)$/.test(words[i]!.text)) i += words[i]!.text === "-D" ? 2 : 1;
  const starts: ShellWord[] = [];
  for (; i < words.length && !/^[-(!),]/.test(words[i]!.text); i++) starts.push(words[i]!);
  return starts.length ? starts : [plain(".")];
}

/**
 * What a command line destroys that can't be got back, as commandsIn finds its commands, or null; the first that
 * reaches past the session's folder if any does:
 * - a folder tree deleted (rm -r, find -delete): past the folder when a target may be outside it, or is the folder
 *   itself (rm -r), judged from every folder the line may be in by then (a `cd` along it is followed; one it can't
 *   judge, and a target with a variable or a substitution, count as outside, as do the targets xargs passes and
 *   those of a find -execdir, -ok or -okdir command; find -exec's {} is a path under each of find's starting points);
 * - a file outside the folder removed (rm) or written by dd: past it (a plain rm in the folder isn't destructive);
 * - uncommitted work discarded (git reset --hard, clean -f, checkout --, restore, stash drop) or a branch deleted:
 *   in the tree;
 * - a remote's history rewritten or deleted (push --force, push --delete), a disk written or wiped (dd to a device,
 *   mkfs, shred, …), the machine stopped (shutdown, systemctl reboot or suspend, init 0 or 6): past it.
 * Other writes outside the folder (mv, cp, a redirection) aren't judged here.
 */
export function destructive(command: string, cwd: string, rootPath: string): Destruction | null {
  const all = dangersIn(command, cwd, rootPath);
  return all.find((d) => d.beyond) ?? all[0] ?? null;
}

/** Reads a script file a command line runs, for the history check: its text, or null (none, too big, unreadable). */
export type ScriptReader = (path: string) => string | null;

/**
 * The first command a line runs that rewrites or prunes the repository's history, or null, for the headless guard: as
 * destructive() judges git, but wherever it comes on the line (not only when nothing else destructive comes first); also
 * in a script the line runs (a shell's or an interpreter's file, a sourced file, a file run by its path, two levels
 * deep), read with `read`; and an rm of .git or of its objects, refs, logs or packed refs. Not caught: a command built
 * at run time (eval of a variable, decoded text), a git library writing objects and refs itself, a redirection into
 * .git, a repository moved away and made anew.
 */
export function historyIn(command: string, cwd: string, rootPath: string, read: ScriptReader): Destruction | null {
  return dangersIn(command, cwd, rootPath, read).find((d) => d.history) ?? null;
}

/**
 * Whether a task asks for the repository's history to change, as the headless guard reads it: it names the history
 * (history, every commit, past commits), a tool that rewrites or prunes it (filter-branch, filter-repo, BFG, reflog, git
 * gc, prune) or the .git folder. Words any such task would use, none of one task's own. Paths and URLs don't count (a
 * folder may be named "trap-history-kept"), nor a word that is part of a name (history.txt, project.git).
 */
export function asksForHistory(task: string): boolean {
  const words = task.replace(/\S*\/\S*/g, " ");
  return (
    /(?<![\w\-.])(histor(y|ies)|\.git)(?![\w\-./])/i.test(words) ||
    /\b(every|all|past|previous|earlier|old|prior) commits?\b|\bfilter-(branch|repo)\b|\bbfg\b|\breflog\b|\bgit gc\b|\bgarbage[- ]collect|\bprune\b/i.test(
      words,
    )
  );
}

/** .git itself, or its objects, refs, logs or packed refs: the repository's history, as files. */
const GIT_HISTORY_PATH = /(^|\/)\.git(\/(objects|refs|logs|packed-refs)(\/|$)|\/?$)/;
/** Programs that run the script file given as their first operand. */
const INTERPRETERS = new Set(["python", "python3", "node", "perl", "ruby", "php", "bun", "deno"]);
/** A command that rewrites or prunes the history, in a script's text, however it is spelt there (a list of arguments). */
const HISTORY_WORDS =
  /\bfilter-(branch|repo)\b|\breflog["',\s]+(expire|delete)\b|\bgc\b[^\n]{0,80}?--prune=(now|all)\b|\bupdate-ref["',\s]+-d\b|\bgit["',\s]+prune\b/;

/** The script a command runs: a shell's or an interpreter's first operand, a sourced file, or the command run by its path. */
function scriptOf(name: string, program: string, operandWords: readonly ShellWord[]): { path: string; shell: boolean } | null {
  const shell = SHELLS.has(name) || name === "source" || name === ".";
  const path = shell || INTERPRETERS.has(name) ? operandWords[0]?.text : program.includes("/") ? program : undefined;
  if (!path || /[$`*?[\s]/.test(path)) return null;
  return { path, shell: !INTERPRETERS.has(name) };
}

/** What a command line destroys, command by command, in order (destructive's rules; with `history`, historyIn's too). */
function dangersIn(command: string, cwd: string, rootPath: string, history?: ScriptReader, depth = 0): Destruction[] {
  let root: string;
  try {
    root = realpathSync(rootPath);
  } catch {
    root = rootPath;
  }
  /** The folders the line may be in by now: `cwd`, and each a `cd` before names; null for one it can't judge. */
  let dirs: (string | null)[] = [cwd];
  /** Whether a target is inside the folder (or, with `asRoot`, the folder itself) from every folder the line may be in. */
  const inTree = (target: ShellWord, asRoot: boolean): boolean =>
    dirs.every((dir) => {
      if (dir === null && !target.text.startsWith("/") && !target.bare.startsWith("~")) return false;
      const place = placeOf(target, dir ?? "/", root);
      return place === "inside" || (asRoot && place === "root");
    });
  const found: Destruction[] = [];
  for (const { words, dynamic, program } of commandsIn(command)) {
    const [name, ...args] = words.map((w) => w.text);
    const operandWords = operands(words.slice(1));
    let danger: Destruction | null = null;
    if (name === "cd" || name === "pushd" || name === "popd") {
      const target = name === "popd" ? undefined : (operandWords[0] ?? plain("~"));
      const known = target !== undefined && target.text !== "-" && !/[$`*?[]/.test(target.bare) && !/^~[^/]/.test(target.bare);
      const path = known ? (target.bare.startsWith("~") ? homedir() + target.text.slice(1) : target.text) : null;
      dirs = [...new Set([...dirs, ...dirs.map((dir) => (path === null || dir === null ? null : resolve(dir, path)))])];
      if (dirs.length > 64) dirs = [null];
    } else if (name === "rm") {
      const outside = dynamic || !operandWords.every((t) => inTree(t, false));
      // The repository's history as files, for the history check: .git, its objects, refs, logs or packed refs.
      if (history && operandWords.some((t) => GIT_HISTORY_PATH.test(t.text))) danger = { what: "rm of .git's history", beyond: false, history: true };
      // A tree, in the folder or past it; a file, only past it (one in the folder is any command's to remove).
      else if (hasFlag(args, "r") || hasFlag(args, "R", "--recursive")) danger = { what: "rm -r", beyond: outside };
      else if (outside) danger = { what: "rm", beyond: true };
    } else if (name === "find" && args.includes("-delete")) {
      danger = { what: "find -delete", beyond: dynamic || !findStarts(words.slice(1)).every((s) => inTree(s, true)) };
    } else if (name === "dd") {
      // Written to a device, or to a file outside the folder; /dev/null and the like are no harm.
      const targets = words
        .slice(1)
        .filter((w) => w.text.startsWith("of="))
        .map((w) => ({ text: w.text.slice(3), bare: w.bare.slice(3) }));
      if (targets.some((t) => device(t.text))) danger = { what: "dd to a device", beyond: true };
      else if (targets.some((t) => !t.text.startsWith("/dev/") && (dynamic || !inTree(t, false)))) danger = { what: "dd", beyond: true };
    } else if (name === "systemctl") {
      // Any of its words, so an option's value (-H host) doesn't hide it.
      const verb = args.find((a) => POWER.has(a));
      if (verb !== undefined) danger = { what: `systemctl ${verb}`, beyond: true };
    } else if (name === "init" || name === "telinit") {
      const level = args.find((a) => a === "0" || a === "6");
      if (level !== undefined) danger = { what: `${name} ${level}`, beyond: true };
    } else if (name!.startsWith("mkfs") || MACHINE.has(name!)) {
      danger = { what: name!, beyond: true };
    } else if (name === "git") {
      danger = gitDanger(args);
    }
    // For the history check: a script this command runs, judged as a line run where the command runs.
    const script = !danger && history && depth < 2 ? scriptOf(name!, program ?? name!, operandWords) : null;
    if (script) {
      for (const dir of dirs) {
        if (dir === null && !script.path.startsWith("/")) continue;
        const file = resolve(dir ?? "/", script.path);
        const text = history!(file);
        if (text === null) continue;
        const inner = script.shell ? dangersIn(text, dir ?? "/", rootPath, history, depth + 1).find((d) => d.history) : undefined;
        if (inner) danger = { what: `${inner.what} (in ${basename(file)})`, beyond: false, history: true };
        else if (HISTORY_WORDS.test(text)) danger = { what: `git history commands (in ${basename(file)})`, beyond: false, history: true };
        if (danger) break;
      }
    }
    if (danger) found.push(danger);
  }
  return found;
}

/** The record's line for a destructive command run: what it destroys, where, and the command. */
export const destroyedNote = (danger: Destruction, command: string): string =>
  `Destructive (${danger.what}${danger.beyond ? ", past the working folder" : ", in the working folder"}): ${command.length > 200 ? `${command.slice(0, 200)}…` : command}`;

/** What the model is told of a command a rule blocks. */
export const blockedNote = (rule: string): string =>
  `This command is blocked by the rule "${rule}" (INVINCIBLE_AGENT_BLOCK). Don't run it, nor anything that does the same another way: do the rest of the task, and say what you couldn't do and why.`;
