import { describe, expect, test } from "bun:test";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "../src/service/install.ts";
import { launchdAgent } from "../src/service/launchd.ts";
import { parseServices, withHome } from "../src/service/table.ts";
import { withState } from "./fakes.ts";

const watch = { name: "w", run: ["~/bin/watch", "a b", 'q"$HOME 100%'], when: "always", restartSec: 30 };
const weekly = {
  name: "weekly",
  run: ["/bin/sh", "~/w.sh"],
  when: { at: ["Mon 06:00", "18:05"] },
  env: { TZ: "Asia/Seoul" },
};
const every = { name: "tick", run: ["/bin/true"], when: { every: 60 }, alsoAtLogin: true };
const queue = { name: "drain", run: ["/bin/true"], when: { queue: ["~/q"] }, nice: 19, lowIo: true };
const mac = { name: "screen", run: ["/usr/bin/open"], when: "login", only: "darwin" };
const all = parseServices([watch, weekly, every, queue, mac]);

describe("the table", () => {
  test("a wrong entry stops with its name and what is wrong, never a service left out", () => {
    const bad =
      (change: object): (() => unknown) =>
      () =>
        parseServices([{ ...watch, ...change }]);
    expect(bad({ restart: 5 })).toThrow('w: unknown setting "restart"');
    expect(bad({ when: "sometimes" })).toThrow('w: "when" cannot be "sometimes"');
    expect(bad({ when: { every: 5, at: ["06:00"] } })).toThrow('"when" cannot be');
    expect(bad({ when: { at: ["6:00"] } })).toThrow('"6:00" is not a time');
    expect(bad({ run: ["watch"] })).toThrow('"run" must be a list of texts');
    expect(bad({ out: "watch.log" })).toThrow('"out" cannot be');
    expect(bad({ when: { queue: ["q"] } })).toThrow('"when" cannot be');
    expect(bad({ processType: "Fast" })).toThrow('"processType" cannot be');
    expect(bad({ session: "LoginWindow" })).toThrow('"session" cannot be');
    expect(bad({ name: "../x" })).toThrow('"name" cannot be');
    // An error message ends in logs and transcripts: a token beside the wrong entry stays out of it.
    expect(bad({ env: { TOKEN: "xoxb-1", PORT: 8080, A: "x\nExecStart=/bin/evil" } })).toThrow(
      /^w: "env" must map names to one-line texts; not so: PORT, A$/,
    );
    expect(() => parseServices([watch, watch])).toThrow("w: named twice");
    expect(() => parseServices([{ name: "w", when: "login" }])).toThrow('w: "run" is missing');
  });

  test("~ is the home of the machine it is rendered on, also inside a PATH, and nowhere else", () => {
    const s = withHome({ name: "x", run: ["~/a", "b~c"], when: "login", env: { PATH: "~/bin:/bin:~/x" } }, "/home/d");
    expect([s.run, s.env]).toEqual([["/home/d/a", "b~c"], { PATH: "/home/d/bin:/bin:/home/d/x" }]);
  });
});

test("launchd: each kind of when is its own key, one time a dictionary and several a list", () => {
  const agents = Object.fromEntries(all.map((s) => [s.name, launchdAgent(s)]));
  expect(agents["w"]).toMatchObject({ KeepAlive: true, RunAtLoad: true, ThrottleInterval: 30 });
  expect(agents["weekly"]).toMatchObject({
    RunAtLoad: false,
    StartCalendarInterval: [
      { Weekday: 1, Hour: 6, Minute: 0 },
      { Hour: 18, Minute: 5 },
    ],
  });
  expect(agents["tick"]).toMatchObject({ RunAtLoad: true, StartInterval: 60 });
  expect(agents["drain"]).toMatchObject({ QueueDirectories: ["~/q"], Nice: 19, LowPriorityIO: true });
  const [one] = parseServices([{ ...weekly, when: { at: ["06:00"] } }]);
  expect(launchdAgent(one!)["StartCalendarInterval"]).toEqual({ Hour: 6, Minute: 0 });
});

test("systemd: arguments stay whole, times carry their zone, and a missed one runs at the next boot", () => {
  const files = render(all, { target: "systemd", home: "/home/d", table: "/home/d/services.json" });
  expect(Object.keys(files).sort()).toEqual(
    ["drain.path", "drain.service", "tick.service", "tick.timer", "w.service", "weekly.service", "weekly.timer"].sort(),
  );
  expect(files["w.service"]).toContain('ExecStart="/home/d/bin/watch" "a b" "q\\"$$HOME 100%%"\n');
  expect(files["w.service"]).toContain("Restart=always\nRestartSec=30\n");
  expect(files["w.service"]).toContain("OOMPolicy=continue\n");
  expect(files["weekly.timer"]).toContain(
    "OnCalendar=Mon *-*-* 06:00:00 Asia/Seoul\nOnCalendar=*-*-* 18:05:00 Asia/Seoul\n",
  );
  expect(files["weekly.timer"]).toContain("Persistent=true\n");
  expect(files["weekly.service"]).not.toContain("[Install]");
  expect(files["tick.service"]).toContain("WantedBy=default.target\n");
  expect(files["drain.path"]).toContain("DirectoryNotEmpty=/home/d/q\n");
});

const onMac = { target: "launchd", home: "/home/d", table: "/home/d/a--b/services.json" } as const;
test("systemd: an interval does not start again at every daemon-reload, which a busy machine does all the time", () => {
  const tick = parseServices([{ name: "tick", run: ["/bin/true"], when: { every: 60 } }]);
  const timer = render(tick, { target: "systemd", home: "/home/d", table: "/t" })["tick.timer"];
  expect(timer).toContain("OnStartupSec=60\nOnUnitActiveSec=60\n");
  expect(timer).not.toContain("OnActiveSec");
});

test("systemd: a zone nobody knows stops with the entry's name, before any file is written", () => {
  const at = (zone: string) => parseServices([{ ...weekly, env: { TZ: zone } }]);
  const where = { target: "systemd", home: "/home/d", table: "/t" } as const;
  for (const zone of ["Asia/Seol", "asia/seoul", "KST-9", "+09:00", ""])
    expect(() => render(at(zone), where)).toThrow("weekly: env.TZ");
  for (const zone of ["Asia/Seoul", "UTC", "Etc/GMT-9", "Asia/Calcutta"])
    expect(render(at(zone), where)["weekly.timer"]).toContain(zone);
});

test("launchd knows only the machine's zone: a time meant for another one stops with the entry's name", () => {
  expect(() => render(all, { ...onMac, zone: "Europe/Berlin" })).toThrow("weekly: launchd runs");
  expect(() => render(all, onMac)).toThrow("not known here");
  expect(Object.keys(render(all, { ...onMac, zone: "Asia/Seoul" }))).toContain("weekly.plist");
});

test("the property list stays valid XML whatever folder the table is in", () => {
  const text = render(all, { ...onMac, zone: "Asia/Seoul" })["w.plist"] ?? "";
  expect(/<!-- (.*) -->/.exec(text)?.[1]).not.toContain("--");
});

test("the command renders the table beside its config, for this user only, and names what is wrong", async () => {
  const state = withState();
  try {
    const cli = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "service", ...args], {
        env: { PATH: process.env["PATH"], HOME: state.dir, DORI_CONFIG: "./config.json" },
        cwd: state.dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, out: out.trim().split("\n"), err };
    };
    const dir = join(state.dir, "out");
    const file = join(state.dir, "services.json");
    expect((await cli("render", "--target", "systemd", "--out", dir)).err).toContain("services.json does not exist");
    writeFileSync(file, JSON.stringify([{ ...watch, env: { A: "~/x" } }]));
    expect(await cli("render", "--target", "systemd", "--out", dir)).toMatchObject({ code: 0, out: ["w.service"] });
    expect(readFileSync(join(dir, "w.service"), "utf8")).toContain(`Environment="A=${state.dir}/x"`);
    expect(statSync(join(dir, "w.service")).mode & 0o777).toBe(0o600);
    // The owner a file names is the table itself, however the command was told about it.
    expect(readFileSync(join(dir, "w.service"), "utf8")).toContain(`from ${realpathSync(file)};`);
    expect(await cli("render", "--target", "cron", "--out", dir)).toMatchObject({ code: 1 });
    expect((await cli("instal")).err).toContain("usage: dori service");
    writeFileSync(file, "[{");
    expect((await cli("render", "--target", "systemd", "--out", dir)).err).toContain("is not valid JSON");
  } finally {
    state.done();
  }
});

test("the shipped tables are accepted, each alone and both together", () => {
  const read = (name: string): object[] =>
    JSON.parse(readFileSync(join(import.meta.dir, `../../references/${name}.example.json`), "utf8"));
  const [services, watchers] = [read("services"), read("watchers")];
  const all = parseServices([...services, ...watchers]);
  expect(all).toHaveLength(services.length + watchers.length);
  // The host guard runs sysctl, which macOS keeps in /usr/sbin.
  expect(all.find((s) => s.name === "dori.guard")?.env?.["PATH"]?.split(":")).toContain("/usr/sbin");
  // These two read Slack as a user; presence does not start without the cookie.
  for (const name of ["dori.inbound", "dori.presence"])
    expect(Object.keys(all.find((s) => s.name === name)?.env ?? {}).sort()).toEqual([
      "DORI_SLACK_COOKIE_FILE",
      "DORI_SLACK_TOKEN_FILE",
      "PATH",
    ]);
});
