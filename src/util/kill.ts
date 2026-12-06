/**
 * Signalling processes safely. Every kill the agent sends goes through guardedKill, which refuses the targets that
 * would reach far beyond what the agent started (-1 is every process the user can signal, 0 and 1 are our own group
 * and init), and our own process, parent and group, whatever the caller passes. Pids that come from anywhere but
 * spawn are checked first with isDescendant.
 */
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

type KillFn = (pid: number, signal?: NodeJS.Signals | number) => boolean;

/** A process's /proc/<pid>/stat fields after its name: state, ppid, pgrp … (Linux); null elsewhere or if gone. */
function procStat(pid: number): string[] | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // "pid (name) state ppid pgrp ...": the name may hold spaces and parentheses, so read from the last ")".
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
}

function psField(pid: number, field: "ppid" | "pgid"): number | null {
  const out = spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8", timeout: 3000 });
  const n = Number(out.stdout?.trim());
  return out.status === 0 && Number.isInteger(n) ? n : null;
}

/** A process's parent, or null if it's gone or can't be read. */
export function parentOf(pid: number): number | null {
  if (process.platform === "linux") {
    const fields = procStat(pid);
    if (!fields) return null;
    const ppid = Number(fields[1]);
    return Number.isInteger(ppid) ? ppid : null;
  }
  return psField(pid, "ppid");
}

let ownGroup: number | null | undefined;

/** Our own process group, or null if it can't be read. */
export function ownProcessGroup(): number | null {
  if (ownGroup === undefined) {
    if (process.platform === "linux") {
      const pgrp = Number(procStat(process.pid)?.[2]);
      ownGroup = Number.isInteger(pgrp) ? pgrp : null;
    } else ownGroup = psField(process.pid, "pgid");
  }
  return ownGroup;
}

/** Whether `pid` is a child, grandchild … of `ancestor` (following parents at most 32 steps). */
export function isDescendant(pid: number, ancestor: number | undefined): boolean {
  if (!ancestor || !Number.isInteger(pid) || pid <= 1) return false;
  let current = pid;
  for (let step = 0; step < 32; step++) {
    const parent = parentOf(current);
    if (parent === null || parent <= 1) return false;
    if (parent === ancestor) return true;
    current = parent;
  }
  return false;
}

/** Whether a kill target (a pid, or a negative process group) is one never to signal. */
export function forbiddenTarget(target: number): boolean {
  if (!Number.isInteger(target) || Math.abs(target) <= 1) return true;
  const own = [process.pid, process.ppid, ownProcessGroup()].filter((n): n is number => typeof n === "number" && n > 0);
  return own.includes(Math.abs(target));
}

/**
 * process.kill, except for targets that are never ours to signal (see forbiddenTarget). True if the signal was
 * sent (for signal 0: the process or group exists); false if refused, or if there was nothing to signal.
 */
export function guardedKill(target: number, signal: NodeJS.Signals | number, kill: KillFn = process.kill.bind(process) as KillFn): boolean {
  if (forbiddenTarget(target)) return false;
  try {
    return kill(target, signal);
  } catch {
    return false;
  }
}

/**
 * The processes of a terminal session, given its (verified) leader: those in its session (Linux, from /proc) or with
 * its terminal as their controlling terminal (elsewhere, from ps -t). Background jobs are among them, in process
 * groups of their own. A process outside can't join the session, so this names only what was started in it. Returns
 * a function that lists them now, or null if the leader's session can't be read.
 */
export function sessionMembers(leader: number): (() => number[]) | null {
  if (!Number.isInteger(leader) || leader <= 1) return null;
  if (process.platform === "linux") {
    const sid = Number(procStat(leader)?.[3]);
    if (!Number.isInteger(sid) || sid <= 1) return null;
    return () => {
      let entries: string[] = [];
      try {
        entries = readdirSync("/proc").filter((e) => /^\d+$/.test(e));
      } catch {
        return [];
      }
      return entries.map(Number).filter((pid) => Number(procStat(pid)?.[3]) === sid);
    };
  }
  const tty = spawnSync("ps", ["-o", "tty=", "-p", String(leader)], { encoding: "utf8", timeout: 3000 }).stdout?.trim();
  if (!tty || tty.startsWith("?")) return null;
  return () =>
    (spawnSync("ps", ["-o", "pid=", "-t", tty], { encoding: "utf8", timeout: 3000 }).stdout ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 1);
}
