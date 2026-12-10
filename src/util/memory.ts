/**
 * The memory the agent's commands can use. `free` and /proc/meminfo show the machine's memory; a container's limit
 * (`docker run --memory=2g`, a cgroup's memory.max) doesn't change what they show, so a 2 GiB container can show
 * 181 GiB, and a build sized to that (32 compile jobs) fills the limit and the container crawls.
 */
import { readFileSync } from "node:fs";
import { totalmem } from "node:os";

export interface MemoryInfo {
  /** What commands can use, in bytes: the machine's memory, or the container's limit when that is lower. */
  usable: number;
  /** What free and the like report, in bytes. */
  reported: number;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The cgroup's memory limit in bytes, or null without one. */
export function cgroupMemoryLimit(read: (path: string) => string | null = readText): number | null {
  // cgroup v2: bytes, or "max" without a limit. cgroup v1: bytes, a number near 2^63 without one.
  const text = (read("/sys/fs/cgroup/memory.max") ?? read("/sys/fs/cgroup/memory/memory.limit_in_bytes"))?.trim();
  if (text === undefined || text === "max") return null;
  const bytes = Number(text);
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

export function memoryInfo(read?: (path: string) => string | null, total: number = totalmem()): MemoryInfo {
  const limit = cgroupMemoryLimit(read);
  return { usable: limit === null ? total : Math.min(total, limit), reported: total };
}

/** Bytes as memory sizes are read: "512 MiB", "1.5 GiB", "181 GiB". */
export function formatMemory(bytes: number): string {
  const gib = bytes / 2 ** 30;
  if (gib < 1) return `${Math.round(bytes / 2 ** 20)} MiB`;
  return `${gib < 10 ? Math.round(gib * 10) / 10 : Math.round(gib)} GiB`;
}
