import { describe, expect, it } from "vitest";
import { describeStep } from "./stepText";

describe("step descriptions", () => {
  it("names the control without its ID or the typed value", () => {
    const step = describeStep({ type: "fill", elementId: "el-4", text: "private value" }, { label: " Company \n name " });
    expect(step).toBe('Fill in "Company name"');
  });

  it("falls back to the visible text and then to a general description", () => {
    expect(describeStep({ type: "click", elementId: "el-1" }, { text: "Send" })).toBe('Click "Send"');
    expect(describeStep({ type: "click", elementId: "el-1" })).toBe("Click on the page");
  });

  it("shows the website of a link, not the whole address", () => {
    expect(describeStep({ type: "navigate", url: "https://www.shop.test/a?token=1" })).toBe("Open shop.test");
    expect(describeStep({ type: "open_tab", url: "not a url" })).toBe("Open a page");
  });

  it("counts grouped actions", () => {
    expect(describeStep({ type: "multi_click", elementIds: ["a", "b"] })).toBe("Click 2 items");
    expect(describeStep({ type: "multi_drag", dragPairs: [{ elementId: "a", targetElementId: "b" }] })).toBe("Drag 1 item");
  });

  it("has no step for answers and a readable one for any other action", () => {
    expect(describeStep({ type: "done" })).toBeUndefined();
    expect(describeStep({ type: "ask_user" })).toBeUndefined();
    expect(describeStep({ type: "go_back" })).toBe("Go back");
  });
});
