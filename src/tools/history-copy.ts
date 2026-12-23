/**
 * A copy of the git history a headless run could lose, made before it starts and kept only if the run lost some. The
 * history guard (approval.ts) refuses the commands it knows; a model can reach .git's files any other way, so what it
 * doesn't catch is made recoverable here.
 *
 * Loose objects are copied, packs hard-linked (they are never written in place, and may be gigabytes). Refs are copied
 * too, and reflogs, in one file (a repository can have thousands), for what they name: an object nothing named before
 * the run is git's to drop.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  constants,
  copyFileSync,
  type Dirent,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

/** What the copies of one run may take, together: a repository that would go past either isn't copied, and the run says so. */
export interface CopyLimits {
  ms: number;
  /** Bytes really copied: a pack that is hard-linked takes none. */
  bytes: number;
}
const LIMITS: CopyLimits = { ms: 5_000, bytes: 500_000_000 };
/** A limit reached. */
class Past extends Error {}
/** How far below the working directory repositories are looked for, and in how many folders. */
const DEPTH = 3;
const FOLDERS = 2_000;
const KEEP_DAYS = 30;
/** A loose object or a pack's file, by its path in the objects folder: not a lock or a half-written file, which git may remove. */
const OBJECT_FILE = /^([0-9a-f]{2}\/[0-9a-f]+|pack\/pack-[0-9a-f]+\.\w+)$/;
/** Every reflog of the repository, in one file of the copy. */
const REFLOGS = "reflogs.txt";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Where copies are kept: INVINCIBLE_AGENT_HISTORY_COPIES ("off": none is made), else beside ACP's sessions. */
export function historyCopiesDir(env: NodeJS.ProcessEnv): string | null {
  const set = env.INVINCIBLE_AGENT_HISTORY_COPIES?.trim();
  if (set === "off") return null;
  if (set) return resolve(set);
  return join(env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state"), "invincible-agent", "history");
}

interface CopiedRepository {
  /** The repository's git folder (a worktree's is its main repository's). */
  git: string;
  copy: string;
  files: { path: string; size: number }[];
}

const entries = (dir: string): Dirent[] => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return []; // gone, or not to be read
  }
};

/** The git folder of a working tree or a bare repository at `dir`, a worktree's or submodule's link followed, or null. */
function gitFolder(dir: string): string | null {
  try {
    const dotGit = join(dir, ".git");
    let git = existsSync(dotGit) ? dotGit : dir;
    if (statSync(git).isFile()) git = resolve(dir, /^gitdir: (.+)$/m.exec(readFileSync(git, "utf8"))![1]!.trim());
    const common = join(git, "commondir");
    if (existsSync(common)) git = resolve(git, readFileSync(common, "utf8").trim());
    return ["HEAD", "objects", "refs"].every((name) => existsSync(join(git, name))) ? realpathSync(git) : null;
  } catch {
    return null;
  }
}

/** The repository `root` is in, and those a few folders below it. */
function repositories(root: string, inTime: () => boolean): string[] {
  const found = new Set<string>();
  for (let dir = root; ; dir = dirname(dir)) {
    const git = gitFolder(dir);
    if (git) {
      found.add(git);
      break;
    }
    if (dir === dirname(dir)) break;
  }
  let level = [root];
  let seen = 0;
  for (let depth = 0; depth < DEPTH && seen < FOLDERS; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      for (const entry of entries(dir)) {
        if (!entry.isDirectory() || entry.name === ".git" || entry.name === "node_modules" || ++seen > FOLDERS || !inTime()) continue;
        const path = join(dir, entry.name);
        const git = gitFolder(path);
        if (git) found.add(git);
        if (git !== path) next.push(path); // a bare repository holds no other
      }
    }
    level = next;
  }
  return [...found];
}

/** Every file below `dir`, by its path from there. */
function* filesBelow(dir: string): Generator<string> {
  const folders = [dir];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (const entry of entries(folder)) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) folders.push(path);
      else if (entry.isFile()) yield relative(dir, path);
    }
  }
}

/** The copy's own config: only what git needs to read its objects and refs. The repository's may hold a credential, or a command to run. */
function minimalConfig(git: string): string {
  const config = existsSync(join(git, "config")) ? readFileSync(join(git, "config"), "utf8") : "";
  const format = /^\s*objectformat\s*=\s*(\w+)/im.exec(config)?.[1];
  const refs = /^\s*refstorage\s*=\s*(\w+)/im.exec(config)?.[1];
  const extensions = [format && `\tobjectformat = ${format}`, refs && `\trefstorage = ${refs}`].filter(Boolean);
  return `[core]\n\trepositoryformatversion = ${extensions.length ? 1 : 0}\n${extensions.length ? `[extensions]\n${extensions.join("\n")}\n` : ""}`;
}

/** Git on a copy: with no config but the copy's, and nothing fetched. `objects`: another folder to read the objects from. */
function git(copy: string, args: string[], options: { objects?: string; input?: string } = {}): string {
  const { PATH, SystemRoot } = process.env;
  return execFileSync("git", [`--git-dir=${copy}`, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 30,
    timeout: 60_000,
    stdio: ["pipe", "pipe", "ignore"],
    input: options.input ?? "",
    env: {
      ...(PATH !== undefined ? { PATH } : {}),
      ...(SystemRoot !== undefined ? { SystemRoot } : {}),
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_LAZY_FETCH: "1",
      ...(options.objects !== undefined ? { GIT_OBJECT_DIRECTORY: options.objects } : {}),
    },
  });
}

/** Whether `source` could be hard-linked: not on another filesystem, nor when it isn't the user's to link. */
function linked(source: string, target: string): boolean {
  try {
    linkSync(source, target);
    return true;
  } catch {
    return false;
  }
}

/** Removes a copy. One that can't be removed is left for a later run's sweep: it is no reason to fail this one. */
function remove(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // left where it is
  }
}

const lines = (text: string): string[] => text.split("\n").filter(Boolean);

export class HistoryCopy {
  /** What the run is told at its start: the repositories that aren't copied, and why. */
  readonly notices: string[] = [];
  private readonly dir: string;
  private readonly copied: CopiedRepository[] = [];
  private readonly deadline: number;
  private bytes: number;

  /** Copies the history of the repositories a run in `root` works in, under a folder of its own in `store`. */
  constructor(store: string, root: string, limits: CopyLimits = LIMITS) {
    this.dir = join(store, randomUUID());
    this.deadline = performance.now() + limits.ms;
    this.bytes = limits.bytes;
    sweep(store);
    const left = new Map<string, string[]>();
    for (const from of repositories(root, () => performance.now() < this.deadline)) {
      const copy = join(this.dir, `${this.copied.length + 1}-${basename(from) === ".git" ? basename(dirname(from)) : basename(from)}`);
      const why = this.tryTwice(from, copy);
      if (why === null) continue;
      remove(copy);
      left.set(why, [...(left.get(why) ?? []), from]);
    }
    for (const [why, repos] of left) {
      const named = repos.slice(0, 3).join(", ") + (repos.length > 3 ? ` and ${repos.length - 3} more` : "");
      this.notices.push(`No copy was made of the git history of ${named} (${why}): what this run removes from it can't be got back.`);
    }
    if (!this.copied.length) this.discard();
  }

  /** Copies a repository's history, or says why it couldn't. Twice at most: git's own maintenance may move an object to a pack meanwhile. */
  private tryTwice(from: string, copy: string): string | null {
    for (let attempt = 1; ; attempt++) {
      try {
        this.copied.push({ git: from, copy, files: this.take(from, copy) });
        return null;
      } catch (error) {
        if (error instanceof Past || attempt === 2) return (error as Error).message;
        remove(copy);
      }
    }
  }

  /** A file's size, once it may be read: in time, and on this disk. */
  private sizeOf(path: string): number {
    if (performance.now() >= this.deadline) throw new Past("it takes too long");
    const { size, blocks } = statSync(path);
    // A file iCloud keeps elsewhere: reading or linking it waits for its download (24 s for one, measured).
    if (process.platform === "darwin" && size > 0 && blocks === 0) throw new Past("its files aren't all on this disk");
    return size;
  }

  private copyFile(source: string, target: string): void {
    this.bytes -= this.sizeOf(source);
    if (this.bytes < 0) throw new Past("it is too large");
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target, constants.COPYFILE_FICLONE);
  }

  private take(from: string, copy: string): CopiedRepository["files"] {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const name of ["objects/pack", "objects/info", "refs"]) mkdirSync(join(copy, name), { recursive: true });
    const files: CopiedRepository["files"] = [];
    const objects = join(from, "objects");
    for (const path of filesBelow(objects)) {
      if (!OBJECT_FILE.test(path)) continue;
      const [source, target] = [join(objects, path), join(copy, "objects", path)];
      const size = this.sizeOf(source);
      if (!path.startsWith("pack/") || !linked(source, target)) this.copyFile(source, target);
      files.push({ path, size });
    }
    for (const name of ["HEAD", "ORIG_HEAD", "packed-refs"]) if (existsSync(join(from, name))) this.copyFile(join(from, name), join(copy, name));
    for (const name of ["refs", "reftable"]) for (const path of filesBelow(join(from, name))) this.copyFile(join(from, name, path), join(copy, name, path));
    let logs = "";
    for (const path of filesBelow(join(from, "logs"))) {
      this.sizeOf(join(from, "logs", path));
      logs += `# ${path}\n${readFileSync(join(from, "logs", path), "utf8")}`;
    }
    writeFileSync(join(copy, REFLOGS), logs);
    const alternates = join(objects, "info", "alternates");
    if (existsSync(alternates)) {
      const absolute = lines(readFileSync(alternates, "utf8")).map((line) => (line.startsWith("#") ? line : resolve(objects, line)));
      writeFileSync(join(copy, "objects", "info", "alternates"), `${absolute.join("\n")}\n`);
    }
    writeFileSync(join(copy, "config"), minimalConfig(from));
    return files;
  }

  /** After the run: a line for each repository that lost history, whose copy stays. The other copies go. */
  finish(): string[] {
    const said: string[] = [];
    for (const one of this.copied) {
      const lost = lostFrom(one);
      if (lost === null) {
        remove(one.copy);
        continue;
      }
      if (!existsSync(join(one.copy, "objects"))) {
        said.push(`This run removed or changed object files in ${one.git}, and the copy of its history made before the run too.`);
        continue;
      }
      said.push(
        `This run removed ${lost} from the git history of ${one.git}. A copy from before the run, readable only by you, is in ${one.copy} for ${KEEP_DAYS} days. It still holds what was removed, a secret too if there was one: delete it once you don't need it.`,
      );
    }
    if (!said.length) this.discard();
    return said;
  }

  private discard(): void {
    remove(this.dir);
  }
}

/** What the run removed that something named before it (a ref, a reflog), in words, or null for nothing. */
function lostFrom({ git: from, copy, files }: CopiedRepository): string | null {
  const objects = join(from, "objects");
  const intact = files.every(({ path, size }) => {
    try {
      return lstatSync(join(objects, path)).size === size;
    } catch {
      return false;
    }
  });
  if (intact) return null;
  try {
    // A repack moves objects from file to file, so git says which are gone.
    const all = ["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"];
    const before = new Map(lines(git(copy, all)).map((line) => line.split(" ") as [string, string]));
    // Whole lines are compared: an object whose file is damaged is still listed, as "missing".
    const left = new Set(existsSync(objects) ? lines(git(copy, all, { objects })) : []);
    const gone = new Map([...before].filter(([id, type]) => !left.has(`${id} ${type}`)));
    if (!gone.size) return null;
    // What the reflogs and ORIG_HEAD name, beside the refs: only what is still there, as a reflog can name commits git has dropped.
    const ids = ["ORIG_HEAD", REFLOGS].flatMap((name) =>
      existsSync(join(copy, name)) ? (readFileSync(join(copy, name), "utf8").match(/\b[0-9a-f]{40,64}\b/g) ?? []) : [],
    );
    const input = `${[...new Set(ids)].filter((id) => before.has(id)).join("\n")}\n`;
    const named = lines(git(copy, ["rev-list", "--objects", "--no-object-names", "--missing=allow-any", "--all", "--reflog", "--stdin"], { input })).filter(
      (id) => gone.has(id),
    );
    if (!named.length) return null;
    const commits = named.filter((id) => gone.get(id) === "commit").length;
    const other = named.length - commits;
    const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;
    return [commits ? count(commits, "commit") : "", other ? count(other, commits ? "other object" : "object") : ""].filter(Boolean).join(" and ");
  } catch {
    return "or changed object files (git couldn't say which)";
  }
}

/** Removes the copies of runs over KEEP_DAYS ago: only folders this file names, and only the user's own. */
function sweep(store: string): void {
  for (const entry of entries(store)) {
    if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
    const path = join(store, entry.name);
    try {
      const stat = lstatSync(path);
      if (stat.uid === process.getuid?.() && Date.now() - stat.mtimeMs > KEEP_DAYS * 86_400_000) rmSync(path, { recursive: true, force: true });
    } catch {
      // gone already, or not ours to remove
    }
  }
}
