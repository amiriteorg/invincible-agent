/**
 * The CPUs the agent's commands can use. `nproc` counts the CPUs a process may be scheduled on (its affinity mask); a
 * container's CPU quota (`docker run --cpus=1`, a cgroup's cpu.max) doesn't change that count, so in a one-CPU
 * container it can say 32, and `make -j32` or `xargs -P 8` then crawl. Node's availableParallelism() is no measure of
 * what nproc says: since libuv 1.49 it applies the quota itself, and said 1 where nproc said 32.
 */
import { availableParallelism, cpus } from "node:os";
import { type ReadText, readSystemFile } from "./sysfs.ts";

export interface CpuInfo {
  /** What commands can use: the reported count, or the container's limit when that is lower. */
  usable: number;
  /** What nproc and the like report. */
  reported: number;
}

/** Node's own CPU counts, for where the affinity mask can't be read (tests give their own). */
export interface CpuCounts {
  /** The CPUs online, as os.cpus() lists them (what Python's os.cpu_count() reports): no quota applies. 0 if unknown. */
  online(): number;
  /** availableParallelism(): it applies a cgroup's quota itself, so it's the last resort. */
  available(): number;
}

const NODE: CpuCounts = { online: () => cpus().length, available: availableParallelism };

/** The CPUs in the process's affinity mask, as nproc counts them (Linux's /proc/self/status), or null where unreadable. */
export function affinityCpus(read: ReadText = readSystemFile): number | null {
  const list = /^Cpus_allowed_list:[ \t]*(\S+)[ \t]*$/m.exec(read("/proc/self/status") ?? "")?.[1];
  if (!list) return null;
  let count = 0;
  for (const range of list.split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(range);
    if (!m) return null;
    const first = Number(m[1]);
    const last = m[2] === undefined ? first : Number(m[2]);
    if (last < first) return null;
    count += last - first + 1;
  }
  return count;
}

/** The cgroup's CPU limit in whole CPUs (a fraction rounds up), or null without one. */
export function cgroupCpuLimit(read: ReadText = readSystemFile): number | null {
  const fromQuota = (quota: number, period: number): number | null => (quota > 0 && period > 0 ? Math.max(1, Math.ceil(quota / period)) : null);
  // cgroup v2: "<quota> <period>", or "max <period>" without a limit.
  const max = read("/sys/fs/cgroup/cpu.max");
  if (max !== null) {
    const [quota, period] = max.trim().split(/\s+/);
    return quota === "max" ? null : fromQuota(Number(quota), Number(period));
  }
  // cgroup v1: a quota of -1 is no limit.
  const quota = read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us");
  const period = read("/sys/fs/cgroup/cpu/cpu.cfs_period_us");
  return quota === null || period === null ? null : fromQuota(Number(quota.trim()), Number(period.trim()));
}

export function cpuInfo(read: ReadText = readSystemFile, counts: CpuCounts = NODE): CpuInfo {
  const online = counts.online();
  const reported = affinityCpus(read) ?? (online > 0 ? online : counts.available());
  const limit = cgroupCpuLimit(read);
  return { usable: limit === null ? reported : Math.min(reported, limit), reported };
}
