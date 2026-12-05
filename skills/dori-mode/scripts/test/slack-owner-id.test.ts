/**
 * With no owner id the receiver hands every member's message to an agent that holds tools; with a malformed one it refuses
 * every message. Both are silent failures unless they are said out loud, so this pins the parse and the warning.
 */
import { expect, test } from "bun:test";

import { ownerFrom } from "../src/messenger/slack-identity.ts";

const capture = (raw: string | undefined) => {
  const said: string[] = [];
  const original = console.log;
  console.log = (line: string) => said.push(String(line));
  try {
    const result = ownerFrom(raw);
    return { result, said };
  } finally {
    console.log = original;
  }
};

test("a well-formed owner id is passed through", () => {
  const { result, said } = capture("U0AB12CD3");
  expect(result).toEqual({ ownerId: "U0AB12CD3" });
  expect(said).toEqual([]);
});

test("whitespace from a copied .env line is trimmed, not treated as a bad id", () => {
  const { result, said } = capture("  U0AB12CD3\n");
  expect(result).toEqual({ ownerId: "U0AB12CD3" });
  expect(said).toEqual([]);
});

test("a workspace id (W…) is accepted too", () => {
  expect(capture("W0AB12CD3").result).toEqual({ ownerId: "W0AB12CD3" });
});

test("an unset id refuses every message and names the variable", () => {
  const { result, said } = capture(undefined);
  expect(result).toEqual({ refuseAll: true });
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("DORI_SLACK_OWNER_ID");
  expect(said[0]).toContain("refusing every Slack message");
});

test("a blank id is treated as unset, not as a filter that drops everyone", () => {
  const { result, said } = capture("   ");
  expect(result).toEqual({ refuseAll: true });
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("DORI_SLACK_OWNER_ID");
});

test("a malformed id refuses every message, and the value is not echoed", () => {
  const { result, said } = capture("xoxp-SECRET-TOKEN");
  expect(result).toEqual({ refuseAll: true });
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("refusing every message");
  // A mispasted token must never reach the lead pane's transcript.
  expect(said[0]).not.toContain("SECRET");
});
