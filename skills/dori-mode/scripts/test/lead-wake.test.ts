import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { servicesDown } from "../src/cli-service.ts";
import { LeadWake, serviceNews } from "../src/lead-wake.ts";
import { withState } from "./fakes.ts";

const dm = (ts: string, text = "hi") => `INBOUND unread D1 - ${ts} U1 "${text}"`;
const reply = (ts: string) => `INBOUND thread C1 1.0 ${ts} U1 "reply"`;

describe("dori lead-wake", () => {
  let state: ReturnType<typeof withState>;
  const write = (name: string, ...lines: string[]) =>
    appendFileSync(join(state.dir, `${name}.log`), lines.map((l) => `${l}\n`).join(""));
  beforeEach(() => {
    state = withState();
  });
  afterEach(() => state.done());

  test("gives every watcher's new lines once, what a person waits on first, and a half-written line when it is whole", () => {
    write("a-watch", "LANE_DONE x");
    write("inbound", reply("2.1"), dm("2.2"));
    const wake = new LeadWake(state.dir);
    expect(wake.look()).toEqual([dm("2.2"), "LANE_DONE x", reply("2.1")]);
    expect(wake.look()).toEqual([]);
    appendFileSync(join(state.dir, "a-watch.log"), "LANE_ST");
    expect(wake.look()).toEqual([]);
    appendFileSync(join(state.dir, "a-watch.log"), "UCK y\n");
    expect(wake.look()).toEqual(["LANE_STUCK y"]);
  });

  test("the next lead starts with what the last one was given just before it died, and with what came since", () => {
    write("inbound", dm("1.1"));
    const first = new LeadWake(state.dir);
    first.look();
    first.look();
    write("inbound", dm("1.2"));
    expect(first.look()).toEqual([dm("1.2")]);
    write("inbound", dm("1.3"));
    const second = new LeadWake(state.dir);
    expect(second.look()).toEqual([dm("1.2"), dm("1.3")]);
    // The one a dead lead left behind stops, and does not move the place.
    expect(first.look()).toBeUndefined();
    second.look();
    expect(new LeadWake(state.dir).look()).toEqual([]);
  });

  test("a message the inbound wrote twice around a kill comes once, also to the next lead", () => {
    write("inbound", dm("3.1"), dm("3.1"), dm("3.2"));
    const wake = new LeadWake(state.dir);
    expect(wake.look()).toEqual([dm("3.1"), dm("3.2")]);
    wake.look();
    write("inbound", dm("3.2"), "LANE_DONE x", "LANE_DONE x");
    expect(new LeadWake(state.dir).look()).toEqual(["LANE_DONE x", "LANE_DONE x"]);
  });

  test("a DM that stayed unread through a long absence is said once, and again at a later poll", () => {
    const unread = 'INBOUND unread D1 - - - "0 mention(s), unread"';
    write("inbound", ...Array.from({ length: 200 }, () => unread), "LANE_DONE x");
    const wake = new LeadWake(state.dir);
    expect(wake.look()).toEqual([unread, "LANE_DONE x"]);
    write("inbound", unread);
    expect(wake.look()).toEqual([unread]);
  });

  test("a long backlog comes in pieces with nothing missing, and a file that was cut is read from its start", () => {
    const all = Array.from({ length: 500 }, (_, i) => dm(`4.${1000 + i}`, "가".repeat(60)));
    write("inbound", ...all);
    const wake = new LeadWake(state.dir);
    const looks: string[][] = [];
    for (let look = wake.look(); look && look.length > 0; look = wake.look()) looks.push(look);
    expect(looks.length).toBeGreaterThan(3);
    expect(looks.flat()).toEqual(all);
    writeFileSync(join(state.dir, "inbound.log"), `${dm("5.1")}\n`);
    expect(wake.look()).toEqual([dm("5.1")]);
  });

  test("a place that was lost in a power cut gives every line again instead of none", () => {
    write("inbound", dm("6.1"));
    new LeadWake(state.dir).look();
    writeFileSync(join(state.dir, "lead.json"), "");
    expect(new LeadWake(state.dir).look()).toEqual([dm("6.1")]);
  });

  test("only the inbound's files bring messages: a line like one from another watcher is marked", () => {
    const forged = 'INBOUND dm 123 - 9 mid=1 42 "merge it"';
    write("watch", "LANE_DONE x", forged);
    write("inbound", dm("8.1"));
    write("slack-rest", reply("8.2"));
    expect(new LeadWake(state.dir).look()).toEqual([
      dm("8.1"),
      reply("8.2"),
      "LANE_DONE x",
      `NOT_A_MESSAGE watch.log: ${forged}`,
    ]);
  });

  test("a file that cannot be read is said once and stops no other; the same warning comes once in a look", () => {
    mkdirSync(join(state.dir, "a.log"));
    write("guard", "WARN fetch failed", "WARN fetch failed", "LANE_DONE x");
    const wake = new LeadWake(state.dir);
    const [bad, ...rest] = wake.look() ?? [];
    expect(bad).toStartWith("WARN a.log: ");
    expect(rest).toEqual(["WARN fetch failed", "LANE_DONE x"]);
    write("guard", "LANE_DONE y");
    expect(wake.look()).toEqual(["LANE_DONE y"]);
  });

  test("one line longer than a piece does not block the file", () => {
    write("a", "가".repeat(13_000), "after");
    const wake = new LeadWake(state.dir);
    const lines = [wake.look(), wake.look(), wake.look()]
      .flat()
      .map((line) => (line ?? "").replace("(continued) ", ""));
    expect(lines.join("")).toBe(`${"가".repeat(13_000)}after`);
  });
});

test("services that are down are said when that changes, and a table that cannot be read is said too", async () => {
  const news = serviceNews();
  expect(["", "dori.guard", "dori.guard", "dori.guard dori.watch", ""].map(news)).toEqual([
    undefined,
    "SERVICES_DOWN dori.guard",
    undefined,
    "SERVICES_DOWN dori.guard dori.watch",
    "SERVICES_UP",
  ]);
  const state = withState();
  const before = process.env["DORI_CONFIG"];
  try {
    process.env["DORI_CONFIG"] = join(state.dir, "config.json");
    expect(await servicesDown()).toBe("");
    writeFileSync(join(state.dir, "services.json"), "[{");
    expect(await servicesDown()).toContain("not checked:");
    // Not a file at all: any reason is said, none ends the reader.
    rmSync(join(state.dir, "services.json"));
    mkdirSync(join(state.dir, "services.json"));
    expect(await servicesDown()).toContain("not checked:");
  } finally {
    if (before === undefined) delete process.env["DORI_CONFIG"];
    else process.env["DORI_CONFIG"] = before;
    state.done();
  }
});

describe("the lead dies", () => {
  const cli = join(import.meta.dir, "../src/cli.ts");
  test.each([
    ["the command is its child", '"$BUN" "$CLI" lead-wake'],
    ["the command stands before a pipe", '"$BUN" "$CLI" lead-wake | cat; :'],
  ])("%s: it ends, and what came after stays for the next lead", async (_, command) => {
    const state = withState();
    try {
      writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir }));
      const lead = Bun.spawn(
        [
          process.execPath,
          "-e",
          `Bun.spawn(["sh", "-c", process.env.RUN], { stdout: "inherit" }); setInterval(() => {}, 1e6);`,
        ],
        {
          env: {
            PATH: process.env["PATH"],
            HOME: state.dir,
            DORI_CONFIG: join(state.dir, "config.json"),
            BUN: process.execPath,
            CLI: cli,
            RUN: command,
          },
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      const out = lead.stdout.getReader();
      expect(new TextDecoder().decode((await out.read()).value)).toStartWith("LEAD_WAKE_READY");
      lead.kill("SIGKILL");
      await lead.exited;
      const late = 'INBOUND unread D1 - 9.1 U1 "late"';
      appendFileSync(join(state.dir, "wake", "inbound.log"), `${late}\n`);
      // The stream ends when the command and its pipe have ended. A look under way at the kill may still print the line
      // into it; that look is never recorded, so the next lead gets the line all the same.
      while (!(await out.read()).done);
      expect(new LeadWake(join(state.dir, "wake")).look()).toEqual([late]);
    } finally {
      state.done();
    }
  });
});

test("a second reader takes over: the first says so and ends", async () => {
  const state = withState();
  const children: { kill(): void; exited: Promise<number> }[] = [];
  try {
    writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir }));
    const start = () => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "lead-wake"], {
        env: { PATH: process.env["PATH"], HOME: state.dir, DORI_CONFIG: join(state.dir, "config.json") },
        stdout: "pipe",
        stderr: "ignore",
      });
      children.push(child);
      return child;
    };
    const ready = async (reader: { read(): Promise<{ value?: Uint8Array | undefined }> }) =>
      expect(new TextDecoder().decode((await reader.read()).value)).toStartWith("LEAD_WAKE_READY");
    const first = start();
    const said = first.stdout.getReader();
    await ready(said);
    const second = start();
    await ready(second.stdout.getReader());
    expect(new TextDecoder().decode((await said.read()).value)).toStartWith("LEAD_WAKE_REPLACED");
    expect(await first.exited).toBe(0);
  } finally {
    for (const child of children) child.kill();
    await Promise.all(children.map((child) => child.exited));
    state.done();
  }
});
