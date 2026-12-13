/**
 * The CPUs the agent's commands can use. `nproc` and Node's availableParallelism() count the CPUs a process may be
 * scheduled on; a container's CPU quota (`docker run --cpus=1`, a cgroup's cpu.max) doesn't change that count, so in
 * a one-CPU container they can say 32, and `make -j32` or `xargs -P 8` then crawl.
 */
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";

export interface CpuInfo {
  /** What commands can use: the reported count, or the container's limit when that is lower. */
  usable: number;
  /** What nproc and the like report. */
  reported: number;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The cgroup's CPU limit in whole CPUs (a fraction rounds up), or null without one. */
export function cgroupCpuLimit(read: (path: string) => string | null = readText): number | null {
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

export function cpuInfo(read?: (path: string) => string | null): CpuInfo {
  const reported = availableParallelism();
  const limit = cgroupCpuLimit(read);
  return { usable: limit === null ? reported : Math.min(reported, limit), reported };
}
