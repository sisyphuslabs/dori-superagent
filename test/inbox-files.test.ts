import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { dutyTick } from "../src/duty.ts";
import type { Deps } from "../src/harness.ts";
import { inboxFile, inboxRefs } from "../src/inbox-files.ts";
import { HcRuntime } from "../src/runtime/hc/index.ts";
import { HerdrRuntime } from "../src/runtime/herdr/index.ts";
import { OmoHostRuntime } from "../src/runtime/omo-host/index.ts";
import { Runtimes } from "../src/runtime/registry.ts";
import type { SessionRef } from "../src/runtime/types.ts";
import { Store } from "../src/store.ts";
import { FakeOmoHost } from "./fake-omo-host.ts";
import { World } from "./fake.ts";

const HERDR_REF: SessionRef = { runtime: "herdr", id: "w1:p3" };
const HC_REF: SessionRef = { runtime: "hc", id: "t7" };
const OMO_ID = "01a1f6ab-7887-758f-95b1-7bff93e12f0e";
const OMO_REF: SessionRef = { runtime: "omo-host", id: OMO_ID };

describe("inbox file naming and round-trip (#417)", () => {
  test("inboxFile uses a distinct prefix per non-herdr runtime and inboxRefs parses all three back", () => {
    const root = mkdtempSync(join(tmpdir(), "dori-inbox-files-"));
    try {
      const store = new Store(root);
      expect(basename(inboxFile(root, HERDR_REF))).toBe("w1_p3.jsonl");
      expect(basename(inboxFile(root, HC_REF))).toBe("hc--t7.jsonl");
      expect(basename(inboxFile(root, OMO_REF))).toBe(`omo-host--${OMO_ID}.jsonl`);
      for (const ref of [HERDR_REF, HC_REF, OMO_REF]) store.enqueue(ref, { at: 1, from: "cli", text: "hi" });
      const refs = inboxRefs(root).sort((a, b) => a.runtime.localeCompare(b.runtime));
      expect(refs).toEqual([HC_REF, HERDR_REF, OMO_REF]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dutyTick routes queued omo-host messages to OmoHostRuntime, not hc", async () => {
    const w = new World();
    const host = new FakeOmoHost();
    host.add({ id: OMO_ID });
    const base = w.deps();
    const d: Deps = {
      ...base,
      runtimes: new Runtimes("herdr", (k) =>
        k === "hc"
          ? new HcRuntime(w.exec, { env: {}, sleep: async () => {}, log: () => {} })
          : k === "omo-host"
            ? new OmoHostRuntime(host.exec, { env: {}, now: () => w.clock, log: () => {} })
            : new HerdrRuntime(w.exec, "", { env: {}, sleep: async () => {} }),
      ),
    };
    try {
      d.store.enqueue(OMO_REF, { at: 1, from: "cli", text: "hello host lane" });
      const events = await dutyTick(d);
      expect(events).toContainEqual({ pane: `omo-host:${OMO_ID}`, action: "flushed" });
      expect(host.calls.filter((c) => c[0] === "prompt")).toEqual([["prompt", OMO_ID, "hello host lane"]]);
      expect(w.calls.filter((c) => c.cmd === "hc")).toEqual([]);
      expect(d.store.inboxPanes()).toEqual([]);
    } finally {
      rmSync(d.store.root, { recursive: true, force: true });
    }
  });

  test("a forwarded inbox targeting an omo-host ref merges cleanly into omo-host--<uuid>.jsonl", () => {
    const root = mkdtempSync(join(tmpdir(), "dori-inbox-forward-omo-"));
    try {
      const store = new Store(root);
      const oldPath = inboxFile(root, HC_REF);
      writeFileSync(`${oldPath}.forward`, `omo-host:${OMO_ID}\n`);
      writeFileSync(oldPath, `${JSON.stringify({ at: 1, from: "cli", text: "late" })}\n`);
      expect(store.forwardOf(HC_REF)).toEqual(OMO_REF);
      expect(store.forwardPending(OMO_REF)).toBe(true);
      store.mergeForwarded(OMO_REF);
      expect(store.queued(OMO_REF).map((m) => m.text)).toEqual(["late"]);
      expect(store.queued(HC_REF)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
