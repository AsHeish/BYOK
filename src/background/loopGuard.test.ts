import { describe, expect, it } from "vitest";
import type { AgentAction, PageObservation } from "../shared/types";
import { createLoopGuard } from "./loopGuard";

const page = (text = "Results") =>
  ({ url: "https://example.test", title: "Page", text, elements: [] }) as unknown as PageObservation;
const click: AgentAction = { type: "click", elementId: "el-1" };

describe("loop guard", () => {
  it("warns on the third identical proposal and stops on the fifth", () => {
    const check = createLoopGuard();
    expect(Array.from({ length: 5 }, () => check(page(), [click], "tab-1"))).toEqual([
      "ok",
      "ok",
      "warn",
      "warn",
      "stop",
    ]);
  });

  it("does not count a changed page, another action or another tab", () => {
    const check = createLoopGuard();
    check(page(), [click], "tab-1");
    check(page(), [click], "tab-1");
    expect(check(page("More results"), [click], "tab-1")).toBe("ok");
    expect(check(page(), [{ ...click, elementId: "el-2" }], "tab-1")).toBe("ok");
    expect(check(page(), [click], "tab-2")).toBe("ok");
  });

  it("ignores waiting", () => {
    const check = createLoopGuard();
    const wait: AgentAction = { type: "wait_for" };
    for (let index = 0; index < 10; index += 1) expect(check(page(), [wait], "tab-1")).toBe("ok");
  });
});
