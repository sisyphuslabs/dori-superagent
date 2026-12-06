/** The 도리톡 scenario against fakes: 도리's answer passes, setup and hub trouble skip, silence fails. */
import { expect, test } from "bun:test";

import { question, runEval } from "../src/live-eval.ts";
import { doritalkRoom } from "../src/live-eval-scenarios.ts";
import { fakeDeps, reply, SETTINGS } from "./live-eval-fakes.ts";

test("도리톡: an answer from another member or with another number does not pass, and the budget ends in fail", async () => {
  const f = fakeDeps((url) => {
    if (url.includes("/send?room=r_dori")) return { id: 7 };
    if (url.includes("/msgs?room=r_dori&since=7"))
      return [
        { id: 8, who: "kuma", kind: "bot", body: question(f.deps).answer },
        { id: 9, who: "도리", kind: "bot", body: "잠깐만" },
      ];
    throw new Error(url);
  });
  const r = await doritalkRoom(f.deps, SETTINGS);
  expect(r.status).toBe("fail");
  expect(r.detail).toContain("1분 안에");
});

test("도리톡: 도리's answer with the number passes, and the question is addressed to 도리", async () => {
  const f = fakeDeps((url) => {
    if (url.includes("/send?room=r_dori")) return { id: 7 };
    return [{ id: 8, who: "도리", kind: "bot", body: `답: ${question(f.deps).answer}` }];
  });
  const r = await doritalkRoom(f.deps, SETTINGS);
  expect(r.status).toBe("pass");
  expect(f.calls[0]?.body).toContain("도리야, [회귀 시험]");
});

test("도리톡 without the owner key is skipped", async () => {
  const { deps } = fakeDeps(() => ({}), { secret: async () => undefined });
  expect((await doritalkRoom(deps, SETTINGS)).status).toBe("skip");
});

test("도리톡: the hub down (5xx or no connection) is a skip", async () => {
  const down = fakeDeps(() => reply("bad gateway", 502));
  expect((await doritalkRoom(down.deps, SETTINGS)).status).toBe("skip");
  const off = fakeDeps(() => ({}), {
    fetch: async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    },
  });
  expect((await doritalkRoom(off.deps, SETTINGS)).detail).toContain("닿지 못했어요");
});

test("도리톡: the Mac bridge down is a skip, not a 20-minute fail", async () => {
  const { deps } = fakeDeps(() => ({}), { serviceUp: async () => false });
  expect((await doritalkRoom(deps, SETTINGS)).detail).toContain("맥 다리");
});

test("도리톡: a refused key or a hub that keeps failing while reading the answer is a skip", async () => {
  const refused = fakeDeps((url) => (url.includes("/send?") ? { id: 7 } : reply({ error: "no" }, 403)));
  expect((await doritalkRoom(refused.deps, SETTINGS)).detail).toContain("읽을 수 없어요");
  const down = fakeDeps((url) => (url.includes("/send?") ? { id: 7 } : reply("bad gateway", 502)));
  expect((await doritalkRoom(down.deps, SETTINGS)).detail).toContain("확인 못 함");
});

test("도리톡: a refused key, a room that is gone, or no message id on send is a skip", async () => {
  for (const code of [401, 403, 404])
    expect((await doritalkRoom(fakeDeps(() => reply({ error: "x" }, code)).deps, SETTINGS)).status).toBe("skip");
  expect((await doritalkRoom(fakeDeps(() => ({ ok: true })).deps, SETTINGS)).detail).toContain("글 번호");
});

test("도리톡: a room that disappears while the answer is awaited is a skip at once, not a 20-minute fail", async () => {
  const f = fakeDeps((url) => (url.includes("/send?") ? { id: 7 } : reply({ error: "없는 방" }, 404)));
  const r = await runEval(f.deps, SETTINGS, { 도리톡: doritalkRoom });
  expect(r[0]?.status).toBe("skip");
  expect(r[0]?.ms).toBeLessThan(SETTINGS.pollMs);
});

test("도리톡: the hub unreachable while the answer is awaited (the call throws) is a skip", async () => {
  let n = 0;
  const f = fakeDeps(() => ({}), {
    fetch: async () => {
      if (++n === 1) return reply({ id: 7 });
      throw new Error("ECONNRESET");
    },
  });
  expect((await doritalkRoom(f.deps, SETTINGS)).detail).toContain("확인 못 함");
});
