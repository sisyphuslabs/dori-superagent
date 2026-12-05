/**
 * 도리톡's channel rules: the answer goes back to that bot's room, and an answer past the body limit is cut into parts
 * (one `doritalk-say` per part) instead of one over-long post.
 */
import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";

import { killGrandchild } from "./run-fixtures.ts";
import { join } from "node:path";

import { postAnswer } from "../src/messenger/channel.ts";
import { doritalkChannel, MAX_DORITALK_CHARS } from "../src/messenger/doritalk-channel.ts";
import { type Ran, run as realRun, type Runner } from "../src/run.ts";
import { withState } from "./channel-fakes.ts";

const recorder = () => {
  const calls: string[][] = [];
  const run: Runner = async (argv): Promise<Ran> => {
    calls.push([...argv]);
    return { code: 0, out: "", err: "" };
  };
  return { calls, channel: doritalkChannel({ say: "/bin/doritalk-say", run }) };
};

test("an answer is posted to that bot's room in one command", async () => {
  const { calls, channel } = recorder();
  await channel.post({ platform: "doritalk", room: "m_dori", messageId: "88" }, "답", true);
  expect(calls).toEqual([["/bin/doritalk-say", "--as", "m_dori", "답"]]);
});

test("an answer that starts with a dash is still the body, not a flag", async () => {
  const { calls, channel } = recorder();
  const body = "- 빌드는 node 22 로 올리면 다시 돈다.";
  await channel.post({ platform: "doritalk", room: "m_dori", messageId: "88" }, body, true);
  expect(calls).toEqual([["/bin/doritalk-say", "--as", "m_dori", body]]);
});

test("a say that never returns is cut off, so one stuck post cannot stall every later answer", () =>
  withState(async (stateDir) => {
    // A real command that really hangs, run through the real runner, shaped like the shipped `doritalk-say`: a shell
    // that forks its transport rather than becoming it, so the forked `sleep` holds the pipes. The channel asks the
    // runner to kill the whole group at the budget; a runner that waited for the pipes would hang past this test's own
    // timeout and fail it. Every forked pid is appended (the room notice runs the script a second time) so none outlives
    // the test, and the 1s budget leaves a fresh script time to fork before the kill.
    const hang = join(stateDir, "hang.sh");
    const pidFile = join(stateDir, "grandchild.pid");
    writeFileSync(hang, `#!/bin/bash\nsleep 30 &\necho $! >> ${pidFile}\nwait\n`);
    chmodSync(hang, 0o755);
    const channel = doritalkChannel({ say: hang, run: realRun, sendTimeoutMs: 1_000, noticeTimeoutMs: 300 });
    try {
      await expect(channel.post({ platform: "doritalk", room: "m_dori", messageId: "88" }, "답", true)).rejects.toThrow(
        /doritalk-say failed for m_dori \(124\)/,
      );
    } finally {
      killGrandchild(pidFile);
    }
  }));

test("a body that is exactly a mode word is refused, not sent for doritalk-say to read as a flag", () =>
  withState(async () => {
    const { calls, channel } = recorder();
    await expect(
      channel.post({ platform: "doritalk", room: "m_dori", messageId: "88" }, "--status", true),
    ).rejects.toThrow(/read the body --status as a mode flag/);
    // The room is told; the flag word itself never reaches the command as an answer.
    expect(calls.some((c) => c[3] === "--status")).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[3]).toContain("올리지 못했어요");
  }));

test("an answer past the body limit is posted in parts, one command each", async () => {
  const { calls, channel } = recorder();
  expect(channel.limit).toBe(MAX_DORITALK_CHARS);
  await postAnswer(
    channel,
    { platform: "doritalk", room: "m_dori", messageId: "88" },
    "가".repeat(MAX_DORITALK_CHARS + 100),
  );
  expect(calls).toHaveLength(2);
  expect(calls[0]?.[3]).toContain("…(이어서)");
});

/** A runner whose first call (the answer) ends with `first`, and every later call (the notice) succeeds. */
const failingOnce = (first: Ran) => {
  const calls: string[][] = [];
  const run: Runner = async (argv): Promise<Ran> => {
    calls.push([...argv]);
    return calls.length === 1 ? first : { code: 0, out: "", err: "" };
  };
  return { calls, channel: doritalkChannel({ say: "/bin/doritalk-say", run }) };
};

const notice = async (first: Ran, isFirstPart = true): Promise<string> => {
  const { calls, channel } = failingOnce(first);
  await expect(
    channel.post({ platform: "doritalk", room: "m_dori", messageId: "88" }, "답", isFirstPart),
  ).rejects.toThrow(new RegExp(`\\(${first.code}\\)`));
  return calls[1]?.[3] ?? "";
};

test("a send that may have reached the hub is reported as unconfirmed, a definite failure as failed", async () => {
  // The runner's budget kill, and the shipped script's own curl bounds: 28 timed out, 52/56 failed after the body went out.
  expect(await notice({ code: 124, out: "", err: "killed by SIGKILL (timeout)" })).toContain(
    "올렸는지 확인하지 못했어요 (보내기 시간 초과)",
  );
  for (const code of [28, 52, 56])
    expect(await notice({ code, out: "", err: "" })).toContain(
      `올렸는지 확인하지 못했어요 (허브 응답 없음, curl 종료 ${code})`,
    );
  // A signal that is not the budget is not called a timeout.
  expect(await notice({ code: 124, out: "", err: "killed by SIGTERM" })).toContain("보내기가 중간에 끊김");
  // Refused connection, HTTP error: the answer did not land.
  for (const code of [7, 22]) expect(await notice({ code, out: "", err: "" })).toContain("올리지 못했어요");
});

test("a later part that fails says the earlier parts are already in the room", async () => {
  expect(await notice({ code: 22, out: "", err: "" }, false)).toContain("뒷부분을 (앞부분은 올라갔어요)");
});
