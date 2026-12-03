import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { main } from "../src/cli.ts";
import { dutyTick } from "../src/duty.ts";
import { send } from "../src/inbox.ts";
import { inboxList } from "../src/inbox-held.ts";
import { groupId } from "../src/runtime/group.ts";
import type { SessionRef } from "../src/runtime/types.ts";
import { terminal } from "./fake-hc.ts";
import { setup } from "./harness-setup.ts";
import { captureIo } from "./inbox-setup.ts";

const remote = { runtime: "hc", id: "remote-test/t7" } as const satisfies SessionRef;
const local = { runtime: "hc", id: "t7" } as const satisfies SessionRef;
const instance = "dori-abcdef0123456789abcdef01";
const lane = "remote-lane";

function fixture() {
  const { w, d, brief } = setup({ runtime: "hc" });
  const group = groupId(d.store.root);
  const worker = terminal({
    name: instance,
    parent: null,
    created_ms: 100,
    labels: { space: "Test", "dori.group": group, "dori.role": "lane", "dori.lane": lane },
  });
  w.hc.terminals.set(remote.id, worker);
  w.hc.terminals.set(local.id, terminal({ labels: { "dori.group": group } }));
  const register = (space = "Test", host = "remote-test") =>
    captureIo(() =>
      main(
        [
          "remote",
          "register",
          lane,
          "--ref",
          `hc:${host}/t7`,
          "--instance",
          instance,
          "--cwd",
          "/w",
          "--space",
          space,
          "--brief",
          brief,
          "--source",
          "fixture-work",
        ],
        d,
      ),
    );
  return { d, w, worker, register };
}

test("registering a remote root is passive and its qualified send and close never touch the matching local id", async () => {
  const { d, w, register } = fixture();
  await register();
  expect(d.store.lane(lane)?.status).toBe("waiting");
  await expect(register()).rejects.toThrow("already registered");
  expect(w.hc.sent).toEqual([]);
  const listed = await captureIo(() => main(["remote", "list", "remote-test"], d));
  expect(listed.out).toBe("hc:remote-test/t7 idle /w");
  expect((await captureIo(() => main(["remote", "probe", lane], d))).out).toBe("hc:remote-test/t7 idle");
  expect(await send(d, "hc:remote-test/t7", "remote payload", "test")).toBe("DELIVERED");
  expect(await send(d, "hc:t7", "local payload", "test")).toBe("DELIVERED");
  expect(w.hc.sent).toEqual([
    { id: remote.id, text: "remote payload" },
    { id: local.id, text: "local payload" },
  ]);
  await captureIo(() => main(["ready", lane, "--text", "fixture complete", "--evidence", "fixture"], d));
  await captureIo(() => main(["done", lane], d));
  expect(w.hc.terminals.has(remote.id)).toBe(false);
  expect(w.hc.terminals.has(local.id)).toBe(true);
  expect(d.store.lane(lane)?.status).toBe("done");
});

test("wrong Space, unreachable host and unregistered refs produce no binding or local fallback", async () => {
  const { d, w, register } = fixture();
  await expect(register("Other")).rejects.toThrow("did not match");
  await expect(register("Test", "other-host")).rejects.toThrow("unavailable");
  await expect(send(d, "hc:remote-test/t7", "unbound payload", "test")).rejects.toThrow("not an open registered lane");
  await expect(main(["start", lane, "--on", "remote-test"], d)).rejects.toThrow("unsupported start option --on");
  await expect(main(["role", "lead", "hc:remote-test/t7"], d)).rejects.toThrow("cannot own Dori roles");
  expect(d.store.lanes()).toEqual([]);
  expect(w.hc.sent).toEqual([]);
});

test("a reused terminal id and name do not receive the old lane's mail or close request", async () => {
  const { d, w, worker, register } = fixture();
  await register();
  worker.created_ms = 200;
  await expect(send(d, lane, "preserve for reconciliation", "test")).rejects.toThrow("incarnation changed");
  await captureIo(() => main(["ready", lane, "--text", "fixture complete", "--evidence", "fixture"], d));
  await expect(main(["done", lane], d)).rejects.toThrow("incarnation changed");
  expect(w.hc.sent).toEqual([]);
  expect(w.hc.terminals.get(remote.id)?.state).toBe("live");
  expect(inboxList(d, lane).entries.map((m) => m.state)).toEqual(["queued"]);
});

test("an accepted send with a lost receipt stays held through duty and requires explicit reconciliation", async () => {
  const { d, w, register } = fixture();
  await register();
  w.hc.knobs.loseSendReceipt = true;
  expect(await send(d, lane, "accepted once", "test")).toBe("HELD");
  w.hc.knobs.loseSendReceipt = false;
  expect(await send(d, lane, "later", "test")).toBe("QUEUED");
  await dutyTick(d);
  expect(inboxList(d, lane).entries.map((m) => m.state)).toEqual(["held", "queued"]);
  expect(w.hc.sent.map((m) => m.text)).toEqual(["accepted once"]);
  await expect(main(["inbox", "resend", lane, "1"], d)).rejects.toThrow("resend is disabled");
  await expect(main(["inbox", "ack", lane, "1"], d)).rejects.toThrow("manual reconciliation");
  await captureIo(() => main(["inbox", "ack", lane, "1", "--receipt", "fixture:accepted-once"], d));
  await dutyTick(d);
  expect(w.hc.sent.map((m) => m.text)).toEqual(["accepted once", "later"]);
  expect(inboxList(d, lane).entries).toEqual([]);
});

test("a forwarded inbox resolves the qualified registered lane, not the local terminal of the same number", async () => {
  const { d, w, worker, register } = fixture();
  await register();
  worker.status = { state: "working", app: "omo" };
  expect(await send(d, lane, "destination inbox", "test")).toBe("QUEUED");
  d.store.enqueue(local, { at: 1, from: "test", text: "old inbox" });
  writeFileSync(`${d.store.inboxPath(local)}.forward`, "hc:remote-test/t7\n");
  worker.status = { state: "idle", app: "omo" };
  await dutyTick(d);
  expect(w.hc.sent.map((m) => m.id)).toEqual([remote.id]);
  expect(w.hc.sent[0]?.text).toContain("old inbox");
  expect(w.hc.sent[0]?.text).toContain("destination inbox");
  expect(inboxList(d, "hc:t7").entries).toEqual([]);
});
