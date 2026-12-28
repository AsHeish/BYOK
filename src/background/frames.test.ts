import { describe, expect, it } from "vitest";
import { getActionFrameId, toFrameLocalAction } from "../shared/frames";
import type { PageObservation } from "../shared/types";
import { mergeFrameObservations } from "./frames";
import { guardObservedAction, validateAgentAction } from "./safety";

function page(documentId: string, url: string, label: string): PageObservation {
  return {
    documentId, formState: `${documentId}-form`, url, title: label, text: `${label} text`, isLoading: false,
    elements: [{ id: "el-1", fingerprint: `${documentId}-print`, tag: "input", label, isDisabled: false, isSensitive: false }],
  } as PageObservation;
}

const top: PageObservation = {
  ...page("top", "https://shop.test/", "Shop"),
  frames: [
    { id: "frame-1", url: "https://pay.test/form", accessible: false },
    { id: "frame-2", url: "https://ads.test/", accessible: false },
  ],
};
const merged = mergeFrameObservations(top, [{ frameId: 7, url: "https://pay.test/form", page: page("pay", "https://pay.test/form", "Card") }], 4000);

function validate(action: Parameters<typeof guardObservedAction>[0], screenshotShown = false) {
  return validateAgentAction({
    modelResponse: { mode: "browser", thought_summary: "", risk_level: "low", action },
    task: "", observation: merged, screenshotShown,
  });
}

describe("embedded frames from other sites", () => {
  it("adds their controls and text, and keeps unread frames marked inaccessible", () => {
    expect(merged.elements.map((element) => element.id)).toEqual(["el-1", "f7-el-1"]);
    expect(merged.elements[1].frameContext).toContain("pay.test");
    expect(merged.text).toContain("Card text");
    expect(merged.frames?.map((frame) => [frame.id, frame.accessible])).toEqual([["f7", true], ["frame-2", false]]);
  });

  it("binds an action to the frame's own document and local element ID", () => {
    const guarded = guardObservedAction({ type: "fill", elementId: "f7-el-1", text: "1" }, merged)!;
    expect(getActionFrameId(guarded)).toBe(7);
    expect(toFrameLocalAction(guarded)).toMatchObject({
      elementId: "el-1",
      guard: { documentId: "pay", formState: "pay-form", url: "https://pay.test/form", targets: { "el-1": "pay-print" } },
    });
    expect(guardObservedAction({ type: "fill", elementId: "el-1", text: "1" }, merged)?.guard?.documentId).toBe("top");
  });

  it("refuses one action across several frames", () => {
    expect(validate({ type: "drag", elementId: "el-1", targetElementId: "f7-el-1" })).toMatchObject({ allowed: false, recoverable: true });
  });
});

describe("clicking by position", () => {
  it("needs a screenshot and a valid position", () => {
    expect(validate({ type: "click_at", x: 5, y: 5 }).allowed).toBe(false);
    expect(validate({ type: "click_at", x: 5, y: 1200 }, true).allowed).toBe(false);
    expect(validate({ type: "click_at", x: 5, y: 5 }, true).allowed).toBe(true);
  });
});
