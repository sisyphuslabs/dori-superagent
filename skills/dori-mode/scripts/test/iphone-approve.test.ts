import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askIphone, ownShot } from "../src/iphone-approve.ts";
import { macDir, stopPath } from "../src/mac-jobs.ts";
import { bot, cleanHomes, empty, homes, idOf, listener, press, quietly, world } from "./iphone-fakes.ts";

afterEach(cleanHomes);

for (const [action, want] of [
  ["go", true],
  ["drop", false],
] as const)
  test(`도리방 ${action} through the real listener answers the waiting iPhone hand (${want})`, async () => {
    const { config, shot } = world();
    const l = listener();
    const b = bot(async (sent, tick) => {
      if (tick === 2) await press(config, l.tg, `ip:${action}:${idOf(sent)}`);
    });
    const ok = await quietly(() => askIphone(config, { kind: "결제", target: "결제 버튼", shot }, b.deps));
    expect(ok).toBe(want);
    expect(b.photos[0]).toContain("iphone.png");
    expect(existsSync(shot)).toBe(false);
    expect(b.sent[0]?.text).toContain("결제 버튼");
    expect(JSON.stringify(b.sent[0]?.markup)).toContain(`ip:go:${idOf(b.sent)}`);
    expect(l.answers[0]).toBe(
      action === "go" ? `${idOf(b.sent)}: 진행 — 아이폰 손이 할게요` : `${idOf(b.sent)}: 버렸어요`,
    );
    empty(config);
    expect(readdirSync(macDir(config, "queue"))).toEqual([]);
  });

test("only the owner's press counts: another user's 진행 leaves the hold waiting until it times out", async () => {
  const { config } = world();
  const l = listener();
  const b = bot(async (sent, tick) => {
    if (tick === 1) await press(config, l.tg, `ip:go:${idOf(sent)}`, 2);
  });
  expect(await quietly(() => askIphone(config, { kind: "송금", target: "보내기" }, b.deps))).toBe(false);
  expect(l.answers[0]).toBe("주인만 누를 수 있어요");
});

test("ten minutes without a press is a no: the hold is withdrawn and a late 진행 does nothing", async () => {
  const { config } = world();
  const b = bot();
  expect(await quietly(() => askIphone(config, { kind: "삭제", target: "사진 삭제" }, b.deps))).toBe(false);
  expect(b.cleared).toEqual([41]);
  expect(b.sent[1]?.text).toContain("시간이 지나서 거절했어요");
  const l = listener();
  await quietly(() => press(config, l.tg, `ip:go:${idOf(b.sent)}`));
  expect(l.answers[0]).toBe(`${idOf(b.sent)}: 이미 처리했어요`);
  empty(config);
});

test("a 도리방 that cannot be reached, 멈춰, or an aborted wait are all a no", async () => {
  const { config, shot } = world();
  const broken = { ...bot().deps, say: async () => Promise.reject(new Error("502")) };
  expect(await quietly(() => askIphone(config, { kind: "게시", target: "올리기", shot }, broken))).toBe(false);
  expect(existsSync(shot)).toBe(false);
  empty(config);
  const b = bot();
  expect(
    await quietly(() =>
      askIphone(config, { kind: "설정 바꾸기", target: "와이파이" }, { ...b.deps, aborted: () => true }),
    ),
  ).toBe(false);
  expect(b.sent[1]?.text).toContain("그만둬서");
  writeFileSync(stopPath(config), "now");
  const s = bot();
  expect(await quietly(() => askIphone(config, { kind: "메시지 보내기", target: "보내기" }, s.deps))).toBe(false);
  expect(s.sent).toEqual([]);
});

test("only a photo in the hand's own dori-iphone- temp folder is deleted", () => {
  const { shot } = world();
  expect(ownShot(shot)).toBe(true);
  const other = mkdtempSync(join(tmpdir(), "someone-else-"));
  homes.push(other);
  writeFileSync(join(other, "a.png"), "PNG");
  expect(ownShot(join(other, "a.png"))).toBe(false);
  expect(ownShot(join(import.meta.dir, "iphone-approve.test.ts"))).toBe(false);
  expect(ownShot("/nope/missing.png")).toBe(false);
});

/** What askIphone printed: a caller tells the owner's 버리기 (IPHONE_DROPPED) from a question that failed. */
const said = async <T>(f: () => Promise<T>): Promise<{ ok: T; lines: string[] }> => {
  const lines: string[] = [];
  const was = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { ok: await f(), lines };
  } finally {
    console.log = was;
  }
};

test("only the owner's 버리기 prints IPHONE_DROPPED: ten minutes and a 도리방 that cannot be reached never do", async () => {
  const { config } = world();
  const l = listener();
  const dropped = await said(() =>
    askIphone(
      config,
      { kind: "결제", target: "결제 버튼" },
      bot(async (sent, tick) => {
        if (tick === 2) await quietly(() => press(config, l.tg, `ip:drop:${idOf(sent)}`));
      }).deps,
    ),
  );
  expect(dropped.ok).toBe(false);
  expect(dropped.lines.some((x) => x.startsWith("IPHONE_DROPPED "))).toBe(true);
  const late = await said(() => askIphone(config, { kind: "삭제", target: "사진 삭제" }, bot().deps));
  expect(late.ok).toBe(false);
  expect(late.lines.some((x) => x.startsWith("IPHONE_DROPPED"))).toBe(false);
  const broken = await said(() =>
    askIphone(
      config,
      { kind: "게시", target: "올리기" },
      { ...bot().deps, say: async () => Promise.reject(new Error("502")) },
    ),
  );
  expect(broken.lines.some((x) => x.startsWith("IPHONE_DROPPED"))).toBe(false);
  expect(broken.lines.some((x) => x.startsWith("IPHONE_APPROVE_ERROR"))).toBe(true);
});
