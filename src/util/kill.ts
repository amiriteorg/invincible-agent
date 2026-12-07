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

/** What sessionMembers reads of the system: /proc on Linux, ps elsewhere (a stub in tests). */
export interface ProcessProbe {
  platform: NodeJS.Platform;
  /** Our own pid. */
  self: number;
  /** Linux: a process's session id, or null if it's gone. */
  sessionOf(pid: number): number | null;
  /** Linux: every process. */
  pids(): number[];
  /** Elsewhere: a process's controlling terminal as ps names it ("ttys002", or "??" for none), or null if it's gone. */
  ttyOf(pid: number): string | null;
  /** Elsewhere: the processes whose controlling terminal it is. */
  pidsOnTty(tty: string): number[];
  /** When each of these processes started, for the ones still there: text that differs for a different process. */
  startsOf(pids: readonly number[]): Map<number, string>;
}

const systemProbe: ProcessProbe = {
  platform: process.platform,
  self: process.pid,
  sessionOf(pid) {
    const sid = Number(procStat(pid)?.[3]);
    return Number.isInteger(sid) ? sid : null;
  },
  pids() {
    try {
      return readdirSync("/proc")
        .filter((e) => /^\d+$/.test(e))
        .map(Number);
    } catch {
      return [];
    }
  },
  ttyOf(pid) {
    const out = spawnSync("ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 });
    const tty = out.stdout?.trim();
    return out.status === 0 && tty ? tty : null;
  },
  pidsOnTty(tty) {
    return (spawnSync("ps", ["-o", "pid=", "-t", tty], { encoding: "utf8", timeout: 3000 }).stdout ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .filter((pid) => Number.isInteger(pid));
  },
  startsOf(pids) {
    const starts = new Map<number, string>();
    if (!pids.length) return starts;
    if (process.platform === "linux") {
      // Field 22 of /proc/<pid>/stat: the start time, in clock ticks since boot.
      for (const pid of pids) {
        const start = procStat(pid)?.[19];
        if (start) starts.set(pid, start);
      }
      return starts;
    }
    const out = spawnSync("ps", ["-o", "pid=,lstart=", "-p", pids.join(",")], { encoding: "utf8", timeout: 3000 });
    for (const line of (out.stdout ?? "").split("\n")) {
      const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
      if (match) starts.set(Number(match[1]), match[2]!);
    }
    return starts;
  },
};

/**
 * The processes of a terminal session, given its (verified) leader, background jobs in groups of their own included.
 * It rests on one assumption, checked here: the PTY helper started the leader in a session of its own (setsid), with
 * the PTY as its controlling terminal. On Linux the leader must lead its session (its session id is its pid); elsewhere
 * its controlling terminal must not be ours. A backend that skipped setsid would leave the leader in our own session,
 * on our own terminal, and listing that would reach the harness and everything beside it; then this returns null and
 * the caller stops only the helper's own group. A process outside can't join the session, so what is listed was
 * started in it. Returns a function that lists the members now (never 0 or 1), or null. Elsewhere than Linux, the
 * members are those on the terminal at the first listing, and later listings give the ones still there, though they
 * may have lost the terminal: by then its name may be another terminal's.
 */
export function sessionMembers(leader: number, probe: ProcessProbe = systemProbe): (() => number[]) | null {
  if (!Number.isInteger(leader) || leader <= 1) return null;
  if (probe.platform === "linux") {
    if (probe.sessionOf(leader) !== leader) return null;
    return () => probe.pids().filter((pid) => pid > 1 && probe.sessionOf(pid) === leader);
  }
  const tty = probe.ttyOf(leader);
  if (!tty || tty.startsWith("?") || tty === probe.ttyOf(probe.self)) return null;
  const leaderStart = probe.startsOf([leader]).get(leader);
  if (leaderStart === undefined) return null;
  // Found by their terminal, whose name macOS gives the next terminal opened anywhere once this one is freed. So they
  // are taken once, at the first listing, and only if the leader was still there after it (while it is, the terminal
  // is this session's); then remembered with their start times, so a later listing still has a job that outlived the
  // hangup, and never a process found on the terminal since (another terminal's) or one that has taken one of their
  // pids.
  let seen: Map<number, string> | null = null;
  return () => {
    if (!seen) {
      seen = new Map();
      const now = probe.pidsOnTty(tty).filter((pid) => pid > 1);
      const found = probe.startsOf([leader, ...now]);
      if (found.get(leader) === leaderStart) for (const pid of now) if (found.has(pid)) seen.set(pid, found.get(pid)!);
    }
    const starts = probe.startsOf([...seen.keys()]);
    return [...seen].filter(([pid, start]) => starts.get(pid) === start).map(([pid]) => pid);
  };
}
