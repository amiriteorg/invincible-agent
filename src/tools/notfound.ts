/**
 * A hint for a command that wasn't found (exit code 127, the most common way a command fails in agent runs): the
 * names on PATH close to it (another version, a known other name, a typo away), the package that provides it where
 * the system can say so offline (Debian's and Ubuntu's command-not-found), and the package managers present.
 */

/** A command name as a shell reports it missing: plain characters only, never a path or anything a shell expands. */
const NAME = "[A-Za-z0-9][A-Za-z0-9._+-]*";

const MISSING = [
  // bash: "bash: foo: command not found", "/path/cmd.sh: line 3: foo: command not found"
  new RegExp(`^(?:[^\\n]*?: )?(?:line \\d+: )?(${NAME}): command not found$`, "gm"),
  // dash and other sh: "sh: 1: foo: not found"
  new RegExp(`^(?:[^\\n]*?: )?\\d+: (${NAME}): not found$`, "gm"),
  // zsh: "zsh: command not found: foo"
  new RegExp(`command not found: (${NAME})$`, "gm"),
  // env, xargs: "env: 'foo': No such file or directory"; timeout, nohup: "failed to run command 'foo': No such file …"
  new RegExp(`^(?:env|xargs): '?(${NAME})'?: No such file or directory$`, "gm"),
  new RegExp(`failed to run command '(${NAME})': No such file or directory$`, "gm"),
];

/** The commands a shell said it couldn't find, from a command's output: three at most, in order. */
export function missingCommands(output: string): string[] {
  const found: string[] = [];
  for (const pattern of MISSING) for (const m of output.matchAll(pattern)) if (!found.includes(m[1]!)) found.push(m[1]!);
  return found.slice(0, 3);
}

/** Other names a command often has, where the first isn't installed. */
const OTHER_NAMES: Readonly<Record<string, readonly string[]>> = {
  python: ["python3"],
  pip: ["pip3"],
  node: ["nodejs"],
  nodejs: ["node"],
  fd: ["fdfind"],
  bat: ["batcat"],
  cc: ["gcc", "clang"],
  gcc: ["cc", "clang"],
  "g++": ["c++", "clang++"],
  "c++": ["g++", "clang++"],
  vim: ["vi", "nvim"],
  nvim: ["vim"],
  "docker-compose": ["docker"],
};

/** A name without its version (python3.11 → python, gcc-12 → gcc). */
const unversioned = (name: string): string => name.replace(/[-.]?\d[\d.]*$/, "");

/** Edits from one name to another, a swap of neighbours counting as one; more than 1 counts as 2. */
function closeness(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 1) return 2;
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return Math.min(2, d[a.length]![b.length]!);
}

/** The names among `available` close to a missing `name`: five at most, the likeliest first. */
export function nearNames(name: string, available: readonly string[]): string[] {
  const base = unversioned(name);
  const scored: [number, string][] = [];
  for (const other of new Set(available)) {
    if (other === name) continue;
    let score: number | null = null;
    if (OTHER_NAMES[name]?.includes(other)) score = 0;
    else if (unversioned(other) === base && base.length >= 2) score = 1;
    else if (name.length >= 4 && (closeness(name, other) <= 1 || closeness(base, unversioned(other)) <= 1)) score = 2;
    if (score !== null) scored.push([score, other]);
  }
  return scored
    .sort((x, y) => x[0] - y[0] || x[1].length - y[1].length || x[1].localeCompare(y[1]))
    .slice(0, 5)
    .map(([, n]) => n);
}

const MANAGERS = ["apt-get", "dnf", "yum", "apk", "pip3", "pip", "uv", "npm", "conda"];

/**
 * A script for the shell the command ran in, run in a subshell so it changes nothing there: the commands on its PATH
 * sharing a name's first two letters, the known other names that exist, the package managers present, and what
 * command-not-found says (where the system has it). `names` are as missingCommands gives them: plain characters only.
 */
export function notFoundProbe(names: readonly string[]): string {
  const q = (s: string): string => `'${s}'`;
  const prefixes = [...new Set(names.map((n) => n.slice(0, 2).toLowerCase()))];
  const others = [...new Set(names.flatMap((n) => OTHER_NAMES[n] ?? []))];
  const awk = `awk ${prefixes.map((p, i) => `-v p${i}=${q(p)}`).join(" ")} '${prefixes.map((_, i) => `index(tolower($0), p${i}) == 1`).join(" || ")}'`;
  return [
    "(",
    `{ if command -v compgen >/dev/null 2>&1; then compgen -c; else IFS=:; for d in $PATH; do ls -1 "$d"; done; fi; } 2>/dev/null | ${awk} | sort -u | head -300 | sed 's/^/cmd /'`,
    ...(others.length ? [`for c in ${others.map(q).join(" ")}; do command -v "$c" >/dev/null 2>&1 && echo "cmd $c"; done`] : []),
    `for m in ${MANAGERS.join(" ")}; do command -v "$m" >/dev/null 2>&1 && echo "manager $m"; done`,
    `if [ -x /usr/lib/command-not-found ]; then for n in ${names.map(q).join(" ")}; do /usr/lib/command-not-found -- "$n" 2>&1 | head -8 | sed "s/^/cnf $n /"; done; fi`,
    ")",
  ].join("\n");
}

/** The hint, from what notFoundProbe printed: one line in brackets. */
export function notFoundHint(names: readonly string[], probeOutput: string): string {
  const lines = probeOutput.split("\n");
  const commands = lines.filter((l) => l.startsWith("cmd ")).map((l) => l.slice(4).trim());
  const managers = [...new Set(lines.filter((l) => l.startsWith("manager ")).map((l) => l.slice(8).trim()))];
  const parts = names.map((name) => {
    const near = nearNames(name, commands);
    const said = lines
      .filter((l) => l.startsWith(`cnf ${name} `))
      .map((l) => l.slice(`cnf ${name} `.length).trim())
      .filter((l) => l && l !== `${name}: command not found`);
    // command-not-found answers by naming the command in quotes ("Command 'cargo' not found, but can be installed
    // with:", "… did you mean:", "… is available in '/sbin/ip'"). Without that it has no answer: its own "cargo: command
    // not found" (dropped above), a missing database, a crash.
    const cnf = said.some((l) => l.includes(`'${name}'`)) ? said.join(" ") : "";
    if (near.length) return `${name}: not on PATH; there is ${near.join(", ")}.${cnf ? ` ${cnf}` : ""}`;
    if (cnf) return `${name}: ${cnf}`;
    return `${name}: not installed, or not on PATH; nothing with a close name is (check with command -v ${name}).`;
  });
  const install = managers.length ? ` To install something: ${managers.join(", ")} ${managers.length === 1 ? "is" : "are"} here.` : "";
  const ended = (part: string): string => (/[.!?:]$/.test(part) ? part : `${part}.`);
  return `[command not found: ${parts.map(ended).join(" ")}${install}]`;
}
