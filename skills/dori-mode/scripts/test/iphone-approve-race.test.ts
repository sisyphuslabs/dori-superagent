import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askIphone,
  decideIphone,
  iphoneDecided,
  iphonePending,
  ownShot,
  parseIphonePress,
  pruneIphone,
} from "../src/iphone-approve.ts";
import { decidePending, macDir } from "../src/mac-jobs.ts";
import { bot, cleanHomes, empty, homes, idOf, listener, press, quietly, world } from "./iphone-fakes.ts";

afterEach(cleanHomes);

for (const fail of ["error", "abort"] as const)
  test(`a 진행 landing while the wait ends on ${fail} is not a yes, and 도리방 is told why`, async () => {
    const { config } = world();
    let stop = false;
    const b = bot(async (sent, tick) => {
      if (tick !== 1) return;
      decideIphone(config, idOf(sent), true);
      if (fail === "abort") stop = true;
      else throw new Error("socket hang up");
    });
    const ok = await quietly(() =>
      askIphone(config, { kind: "송금", target: "보내기" }, { ...b.deps, aborted: () => stop }),
    );
    expect(ok).toBe(false);
    expect(b.sent.at(-1)?.text).toContain("진행을 받았지만");
    empty(config);
  });

test("a 진행 that wins the race against an aborted wait is not a yes, and leaves nothing behind", async () => {
  const { config } = world();
  let stop = false;
  const b = bot(async (sent, tick) => {
    if (tick === 1) {
      decideIphone(config, idOf(sent), true);
      stop = true;
    }
  });
  const ok = await quietly(() =>
    askIphone(config, { kind: "결제", target: "결제 버튼" }, { ...b.deps, aborted: () => stop }),
  );
  expect(ok).toBe(false);
  empty(config);
});

test("a photo 도리방 refuses still asks, and the photo is gone", async () => {
  const { config, shot } = world();
  const l = listener();
  const b = bot(async (sent, tick) => {
    if (tick === 1) await press(config, l.tg, `ip:go:${idOf(sent)}`);
  });
  const deps = { ...b.deps, photo: async () => Promise.reject(new Error("413")) };
  expect(await quietly(() => askIphone(config, { kind: "게시", target: "올리기", shot }, deps))).toBe(true);
  expect(existsSync(shot)).toBe(false);
  empty(config);
});

test("a hold left by a killed waiter: its press is refused as expired, and the next hold sweeps the leftovers", async () => {
  const { config } = world();
  const hold = join(iphonePending(config), "mdead.json");
  const answer = join(iphoneDecided(config), "mold");
  writeFileSync(hold, JSON.stringify({ id: "mdead", iphone: { kind: "결제", target: "결제" } }));
  writeFileSync(join(iphonePending(config), "mdead2.json"), "{}");
  writeFileSync(answer, "go");
  const ago = new Date(Date.now() - 3_600_000);
  for (const f of [hold, answer, join(iphonePending(config), "mdead2.json")]) utimesSync(f, ago, ago);
  const l = listener();
  await quietly(() => press(config, l.tg, "ip:go:mdead"));
  expect(l.answers[0]).toBe("mdead: 시간이 지나 거절됐어요");
  expect(existsSync(hold)).toBe(false);
  expect(existsSync(answer)).toBe(true);
  pruneIphone(config);
  empty(config);
});

test("nothing but 도리방's ip: press answers an iPhone hold: not `mac approve`, not a 맥손 button", async () => {
  const { config } = world();
  const l = listener();
  const b = bot(async (sent, tick) => {
    if (tick !== 1) return;
    const id = idOf(sent);
    expect(decidePending(config, id, true)).toBe(false);
    await press(config, l.tg, `mac:go:${id}`);
  });
  expect(await quietly(() => askIphone(config, { kind: "결제", target: "결제 버튼" }, b.deps))).toBe(false);
  expect(l.answers[0]).toContain("이미 처리했어요");
  expect(readdirSync(macDir(config, "queue"))).toEqual([]);
  empty(config);
});

test("a hold that cannot be withdrawn is a no at once, and only newId-shaped ids are pressable", async () => {
  const { config } = world();
  const b = bot(async (_sent, tick) => {
    if (tick === 10) chmodSync(iphonePending(config), 0o500);
  });
  const ok = await quietly(() => askIphone(config, { kind: "결제", target: "결제 버튼" }, b.deps)).finally(() =>
    chmodSync(iphonePending(config), 0o700),
  );
  expect(ok).toBe(false);
  expect(b.sent.at(-1)?.text).toContain("시간이 지나서 거절했어요");
  expect(parseIphonePress("ip:go:mmxdh5numtw")).toEqual({ go: true, id: "mmxdh5numtw" });
  for (const bad of ["ip:go:../x", "ip:go:m", "ip:go:Mabc1", "ip:ok:mabc12"])
    expect(parseIphonePress(bad)).toBeUndefined();
});

test("a 도리방 that never answers still ends the ask as a no, by the deadline", async () => {
  const { config } = world();
  const b = bot();
  const hang = { ...b.deps, say: () => new Promise<number>(() => {}), waitMs: 30, tickMs: 10, graceMs: 30 };
  const started = Date.now();
  expect(await quietly(() => askIphone(config, { kind: "결제", target: "결제 버튼" }, hang))).toBe(false);
  expect(Date.now() - started).toBeLessThan(2_000);
  empty(config);
});

test("the shot folder must be the hand's own, inside this user's temp folder, with no detours", () => {
  const dir = mkdtempSync(join(tmpdir(), "dori-iphone-t-"));
  homes.push(dir);
  writeFileSync(join(dir, "s.png"), "P", { mode: 0o600 });
  expect(ownShot(join(dir, "s.png"))).toBe(true);
  writeFileSync(join(dir, "open.png"), "P", { mode: 0o644 });
  expect(ownShot(join(dir, "open.png"))).toBe(false);
  const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
  homes.push(elsewhere);
  writeFileSync(join(elsewhere, "real.png"), "P");
  symlinkSync(join(elsewhere, "real.png"), join(dir, "link.png"));
  expect(ownShot(join(dir, "link.png"))).toBe(false);
  const shared = join("/tmp", `dori-iphone-${process.pid}`);
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, "s.png"), "P");
  expect(ownShot(join(shared, "s.png"))).toBe(realpathSync(tmpdir()).startsWith("/private/tmp"));
  rmSync(shared, { recursive: true, force: true });
});

test("a signal takes the hold back at once: a press right after it finds nothing to approve", async () => {
  const { config } = world();
  let drop: (() => void) | undefined;
  let stop = false;
  const l = listener();
  const b = bot(async (sent, tick) => {
    if (tick !== 1) return;
    stop = true;
    drop?.();
    await press(config, l.tg, `ip:go:${idOf(sent)}`);
  });
  const onHold = (f: () => void) => {
    drop = f;
  };
  const deps = { ...b.deps, aborted: () => stop, onHold };
  expect(await quietly(() => askIphone(config, { kind: "결제", target: "결제 버튼" }, deps))).toBe(false);
  expect(l.answers[0]).toContain("이미 처리했어요");
  empty(config);
});

test("a press on a hold whose waiter process is gone is refused at once, not only after its life", async () => {
  const { config } = world();
  const dead = Bun.spawnSync(["true"]).pid;
  writeFileSync(join(iphonePending(config), "mgone.json"), JSON.stringify({ id: "mgone", pid: dead, iphone: {} }));
  const l = listener();
  await quietly(() => press(config, l.tg, "ip:go:mgone"));
  expect(l.answers[0]).toBe("mgone: 시간이 지나 거절됐어요");
  empty(config);
});
