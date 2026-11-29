import { expect, test } from "bun:test";

import { addressedElsewhere } from "../src/messenger/discord-bot-replies.ts";

const msg = (text: string, more: { mentions?: string[]; replyToAuthor?: string } = {}) => ({
  author: "sseritwo_51107",
  text,
  ...more,
});

test("지브가 다른 봇만 멘션하거나 다른 봇 글에 답장하면 도리는 끼어들지 않는다 (장부 2026-11-29)", () => {
  expect(addressedElsewhere(msg("<@1555428417510314034> 이거 해줘", { mentions: ["초파"] }))).toBe(true);
  expect(addressedElsewhere(msg("그건 다시 봐", { replyToAuthor: "상디" }))).toBe(true);
});

test("도리를 같이 부르거나 도리 글에 답장하면 답한다", () => {
  expect(addressedElsewhere(msg("초파랑 도리 둘 다 봐", { mentions: ["초파"] }))).toBe(false);
  expect(addressedElsewhere(msg("<@1560538193735188561> 너는?", { mentions: ["초파", "Dori Dori"] }))).toBe(false);
  expect(addressedElsewhere(msg("이거 맞아?", { replyToAuthor: "Dori Dori" }))).toBe(false);
});

test("아무도 지정 안 한 글, 자기 글에 단 답장은 지정으로 보지 않는다", () => {
  expect(addressedElsewhere(msg("오늘 뭐 할까"))).toBe(false);
  expect(addressedElsewhere(msg("덧붙임", { replyToAuthor: "sseritwo_51107" }))).toBe(false);
});
