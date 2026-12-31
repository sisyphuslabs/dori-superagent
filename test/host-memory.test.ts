import { expect, test } from "bun:test";

import { cgroupMemoryFiles, machineFreePct, usableMemory } from "../src/host.ts";

const GB = 1024 ** 3;
const MEMINFO = "MemTotal:       129499136 kB\nMemFree:        90000000 kB\nMemAvailable:   107374182 kB\n";
const group = (dir: string, max: string, current = 0, stat = ""): [string, string][] => [
  [`${dir}/memory.max`, `${max}\n`],
  [`${dir}/memory.current`, `${current}\n`],
  [`${dir}/memory.stat`, stat],
];

test("the limits of a process are those of its own cgroup and of every group above it", () => {
  const files = cgroupMemoryFiles("0::/user.slice/app.slice\n").filter((f) => f.endsWith(".max"));
  expect(files).toEqual([
    "/sys/fs/cgroup/user.slice/app.slice/memory.max",
    "/sys/fs/cgroup/user.slice/memory.max",
    "/sys/fs/cgroup/memory.max",
  ]);
  // A container with its own cgroup namespace sees itself as the root; cgroup v1 has no such line.
  expect(cgroupMemoryFiles("0::/\n")[0]).toBe("/sys/fs/cgroup/memory.max");
  expect(cgroupMemoryFiles("4:memory:/docker/abc\n")).toEqual([]);
});

test("a cgroup limit that leaves less than the machine has is what a process may use", () => {
  const stat = `anon ${5 * GB}\ninactive_file ${GB}\nactive_file ${GB}\nslab_reclaimable 0\n`;
  const limited = usableMemory(MEMINFO, new Map(group("/sys/fs/cgroup", String(8 * GB), 7 * GB, stat)), 20);
  expect(limited).toEqual({ totalGb: 8, freeGb: 3 });
});

test("the tightest level wins, wherever it is", () => {
  const levels = [...group("/sys/fs/cgroup/a/b", "max", GB), ...group("/sys/fs/cgroup/a", String(4 * GB), 5 * GB)];
  expect(usableMemory(MEMINFO, new Map(levels), 20)).toEqual({ totalGb: 4, freeGb: 0 });
});

test("a roomy small group does not hide an almost full machine, nor an almost full group above it", () => {
  const full = "MemTotal: 129499136 kB\nMemAvailable: 10485760 kB\n";
  const roomy = group("/sys/fs/cgroup/a/b", String(8 * GB), GB);
  // 7 of 8 GB is fewer GB than the machine's 10 of 123.5, but only the machine is below the caller's 20%.
  expect(usableMemory(full, new Map(roomy), 20)).toEqual({ totalGb: 123.5, freeGb: 10 });
  const levels = [...roomy, ...group("/sys/fs/cgroup/a", String(64 * GB), 54 * GB)];
  expect(usableMemory(MEMINFO, new Map(levels), 20)).toEqual({ totalGb: 64, freeGb: 10 });
  // And a group with little left is not hidden by a machine with a lower share of a larger total.
  const small = group("/sys/fs/cgroup", String(2 * GB), GB);
  const machine = "MemTotal: 129499136 kB\nMemAvailable: 51799654 kB\n";
  expect(usableMemory(machine, new Map(small), 20)).toEqual({ totalGb: 2, freeGb: 1 });
});

test("the hourly loop's reading follows the files of its own cgroup, and works without /proc", () => {
  const files = new Map<string, string>([
    ["/proc/self/cgroup", "0::/box\n"],
    ["/proc/meminfo", MEMINFO],
    ...group("/sys/fs/cgroup/box", String(4 * GB), 3 * GB),
  ]);
  expect(machineFreePct((path) => files.get(path))).toBe(25);
  expect(machineFreePct(() => undefined)).toBeWithin(0, 101);
});

test("without a limit, with one above what the machine has left, or with unreadable files, the machine decides", () => {
  const machine = { totalGb: 123.5, freeGb: 107374182 / 1024 ** 2 };
  const none: [string, string][][] = [
    [],
    group("/sys/fs/cgroup", "max", GB),
    group("/sys/fs/cgroup", String(200 * GB), GB),
    [["/sys/fs/cgroup/memory.max", ""]],
  ];
  for (const files of none) expect(usableMemory(MEMINFO, new Map(files), 20)).toEqual(machine);
  expect(usableMemory("", new Map(), 20)).toBeUndefined();
});
