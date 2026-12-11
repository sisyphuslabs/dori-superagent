import { expect, test } from "bun:test";
import type { Browser } from "playwright-core";

import { openPage } from "../src/sns-browser.ts";

/** A browser whose next page navigates with `goto`; `closed` counts the pages that were closed. */
const fakeBrowser = (goto: () => Promise<void>) => {
  const closed = { count: 0 };
  const page = {
    goto,
    waitForTimeout: async () => undefined,
    close: async () => {
      closed.count += 1;
    },
  };
  return { browser: { newPage: async () => page } as unknown as Browser, closed };
};

test("a navigation failure rejects with its cause and closes the page it opened", async () => {
  const { browser, closed } = fakeBrowser(async () => {
    throw new Error("page.goto: net::ERR_CONNECTION_RESET");
  });
  await expect(openPage(browser, "https://example.test/")).rejects.toThrow("net::ERR_CONNECTION_RESET");
  expect(closed.count).toBe(1);
});

test("an open page is returned to the caller and stays open", async () => {
  const { browser, closed } = fakeBrowser(async () => undefined);
  const page = await openPage(browser, "https://example.test/");
  expect(page).toBeDefined();
  expect(closed.count).toBe(0);
});
