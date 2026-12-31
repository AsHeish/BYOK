import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdPageTimeouts, sendTabMessage } from "./chromeAsync";
import { isPageTimeout } from "./wait";

let respond: (value: unknown) => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("chrome", {
    runtime: {},
    tabs: {
      sendMessage: (_tab: number, _message: unknown, _options: unknown, reply: typeof respond) => {
        respond = reply;
      },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a page that does not answer", () => {
  it("fails after the time limit", async () => {
    const error = sendTabMessage(1, { type: "CONTENT_READ_PAGE" }).catch((reason: unknown) => reason);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(isPageTimeout(await error)).toBe(true);
  });

  it("waits without a limit while the user reviews a form in that tab", async () => {
    const result = sendTabMessage(1, { type: "CONTENT_READ_PAGE" });
    holdPageTimeouts(2);
    holdPageTimeouts(1);
    await vi.advanceTimersByTimeAsync(600_000);
    respond({ ok: true });
    await expect(result).resolves.toEqual({ ok: true });
  });
});
