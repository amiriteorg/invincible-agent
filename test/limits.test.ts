/**
 * A container's CPU and memory limits, read from fake /proc and /sys trees, and the system prompt's lines for them.
 *
 * #21's CPU warning never showed in a TB2 trial: it compared the cgroup's quota with availableParallelism(), which
 * applies the quota itself since libuv 1.49, so a one-CPU container on a 32-CPU host said a bare "CPUs: 1" while nproc
 * said 32, and the model built with make -j32 in 2 GiB. These tests pin the counts and the lines, with Node's own
 * counts faked to apply the quota, so the warning can't go quiet again.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { systemPrompt } from "../src/agent/prompt.ts";
import { type CpuCounts, type CpuInfo, cpuInfo } from "../src/util/cpus.ts";
import { type MemoryInfo, memoryInfo } from "../src/util/memory.ts";
import { type ReadText, readSystemFile } from "../src/util/sysfs.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * A fake root holding these files, read as the agent reads /proc and /sys. A null makes the path unreadable: a folder
 * where the file should be, which no one, root included, can read as a file.
 */
function tree(files: Record<string, string | null>): ReadText {
  const root = mkdtempSync(join(tmpdir(), "ia-limits-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);
    if (content === null) mkdirSync(file, { recursive: true });
    else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
  return (path) => readSystemFile(join(root, path));
}

const status = (list: string) => `Name:\tnode\nCpus_allowed:\tffffffff\nCpus_allowed_list:\t${list}\nMems_allowed_list:\t0\n`;
/** Node in a container since libuv 1.49: availableParallelism() is the quota; os.cpus() lists the host's CPUs. */
const node = (quota: number, online = 32): CpuCounts => ({ online: () => online, available: () => quota });

const GiB = 2 ** 30;
const meminfo = (kib: number) => `MemTotal:       ${kib} kB\nMemFree:        1024 kB\nMemAvailable:   2048 kB\n`;
const HOST = 181 * GiB;

/** The system prompt's Environment lines for these counts. */
function lines(cpus: CpuInfo, memory: MemoryInfo): string[] {
  const prompt = systemPrompt({
    cwd: tmpdir(),
    platform: "linux (x64)",
    shell: "bash",
    date: "2026-12-10",
    interactive: false,
    defaultTimeoutS: 120,
    cpus,
    memory,
  });
  return prompt.split("\n").filter((line) => /^- (CPUs|Memory):/.test(line));
}
const NO_MEMORY_LIMIT: MemoryInfo = { usable: HOST, reported: HOST };
const NO_CPU_LIMIT: CpuInfo = { usable: 32, reported: 32 };

describe("a container's CPU limit", () => {
  it("keeps #21's warning where availableParallelism() is the quota: nproc's count is the affinity mask's", () => {
    const info = cpuInfo(tree({ "/proc/self/status": status("0-31"), "/sys/fs/cgroup/cpu.max": "100000 100000\n" }), node(1));
    assert.deepEqual(info, { usable: 1, reported: 32 });
    assert.deepEqual(lines(info, NO_MEMORY_LIMIT), [
      "- CPUs: 1 usable (a container limit; nproc and the like report 32): size parallel work (make -j, xargs -P, worker counts) to it",
    ]);
    // Without the mask, the CPUs online, which no quota changes; never availableParallelism() while they're known.
    assert.deepEqual(cpuInfo(tree({ "/sys/fs/cgroup/cpu.max": "100000 100000\n" }), node(1)), { usable: 1, reported: 32 });
  });

  it("reads cgroup v1's quota and period", () => {
    const read = tree({
      "/proc/self/status": status("0-31"),
      "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "200000\n",
      "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n",
    });
    const info = cpuInfo(read, node(2));
    assert.deepEqual(info, { usable: 2, reported: 32 });
    assert.match(lines(info, NO_MEMORY_LIMIT)[0]!, /^- CPUs: 2 usable \(a container limit; nproc and the like report 32\)/);
    // v1's "no limit" is a quota of -1.
    const unlimited = tree({
      "/proc/self/status": status("0-31"),
      "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1\n",
      "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n",
    });
    assert.deepEqual(cpuInfo(unlimited, node(32)), { usable: 32, reported: 32 });
  });

  it("says the bare count without a limit: no cgroup, v2's max, or a quota above the CPUs the mask allows", () => {
    assert.deepEqual(cpuInfo(tree({ "/proc/self/status": status("0-31") }), node(32)), { usable: 32, reported: 32 });
    const max = cpuInfo(tree({ "/proc/self/status": status("0-3,8-11"), "/sys/fs/cgroup/cpu.max": "max 100000\n" }), node(8));
    assert.deepEqual(max, { usable: 8, reported: 8 });
    const above = cpuInfo(tree({ "/proc/self/status": status("0-1"), "/sys/fs/cgroup/cpu.max": "400000 100000\n" }), node(2));
    assert.deepEqual(above, { usable: 2, reported: 2 });
    assert.deepEqual(lines(above, NO_MEMORY_LIMIT), ["- CPUs: 2"]);
  });

  it("reports no limit, rather than guess or fail, where a file is unreadable or makes no sense", () => {
    const mask = status("0-31");
    for (const cpuMax of [null, "", "lots\n", "100000\n", "-1 100000\n"]) {
      assert.deepEqual(
        cpuInfo(tree({ "/proc/self/status": mask, "/sys/fs/cgroup/cpu.max": cpuMax }), node(1)),
        { usable: 32, reported: 32 },
        `cpu.max ${JSON.stringify(cpuMax)}`,
      );
    }
    // A mask it can't read: the CPUs online, and availableParallelism() only where those aren't known either.
    for (const unreadable of [null, status("0-x"), status("3-1"), "Name:\tnode\n"]) {
      assert.deepEqual(cpuInfo(tree({ "/proc/self/status": unreadable }), node(4, 32)), { usable: 32, reported: 32 });
    }
    assert.deepEqual(cpuInfo(tree({}), node(4, 0)), { usable: 4, reported: 4 });
  });
});

describe("a container's memory limit", () => {
  it("gives a line when memory.max is below what free shows, sized as people read it", () => {
    const info = memoryInfo(tree({ "/proc/meminfo": meminfo(HOST / 1024), "/sys/fs/cgroup/memory.max": `${2 * GiB}\n` }), () => HOST);
    assert.deepEqual(info, { usable: 2 * GiB, reported: HOST });
    assert.deepEqual(lines(NO_CPU_LIMIT, info), [
      "- CPUs: 32",
      "- Memory: 2 GiB usable (a container limit; free and the like report 181 GiB): size parallel builds and workers to it",
    ]);
    assert.match(
      lines(NO_CPU_LIMIT, { usable: 1.5 * GiB, reported: 7.6 * GiB })[1]!,
      /^- Memory: 1\.5 GiB usable \(a container limit; free and the like report 7\.6 GiB\)/,
    );
    assert.match(lines(NO_CPU_LIMIT, { usable: 512 * 2 ** 20, reported: 16 * GiB })[1]!, /^- Memory: 512 MiB usable/);
  });

  it("reads free's total from /proc/meminfo, not from os.totalmem(), which may apply the limit too", () => {
    // As availableParallelism() came to: a totalmem() that answers with the cgroup's limit mustn't hide it.
    const info = memoryInfo(tree({ "/proc/meminfo": meminfo(HOST / 1024), "/sys/fs/cgroup/memory.max": `${2 * GiB}\n` }), () => 2 * GiB);
    assert.deepEqual(info, { usable: 2 * GiB, reported: HOST });
    // Without /proc/meminfo (macOS), os.totalmem().
    assert.deepEqual(
      memoryInfo(tree({}), () => 16 * GiB),
      { usable: 16 * GiB, reported: 16 * GiB },
    );
  });

  it("reads cgroup v1's limit_in_bytes, whose no-limit value is near 2^63", () => {
    const v1 = (limit: string) => memoryInfo(tree({ "/proc/meminfo": meminfo(HOST / 1024), "/sys/fs/cgroup/memory/memory.limit_in_bytes": limit }), () => HOST);
    assert.deepEqual(v1(`${4 * GiB}\n`), { usable: 4 * GiB, reported: HOST });
    assert.deepEqual(v1("9223372036854771712\n"), { usable: HOST, reported: HOST });
  });

  it("gives no line without a limit below free's total: no cgroup, v2's max, a limit above it, or an unreadable file", () => {
    for (const memoryMax of [undefined, "max\n", `${256 * GiB}\n`, null, "", "lots\n", "-5\n", "0\n"]) {
      const files: Record<string, string | null> = { "/proc/meminfo": meminfo(HOST / 1024) };
      if (memoryMax !== undefined) files["/sys/fs/cgroup/memory.max"] = memoryMax;
      const info = memoryInfo(tree(files), () => HOST);
      assert.deepEqual(info, { usable: HOST, reported: HOST }, `memory.max ${JSON.stringify(memoryMax)}`);
      assert.deepEqual(lines(NO_CPU_LIMIT, info), ["- CPUs: 32"]);
    }
  });
});
