import { describe, expect, it } from "vitest";
import type { DomElementInfo, PageObservation } from "../shared/types";
import { describePageChange } from "./pageChange";

const button = (id: string, text: string, extra: Partial<DomElementInfo> = {}) =>
  ({ id, tag: "button", text, isDisabled: false, isSensitive: false, ...extra }) as DomElementInfo;
const page = (elements: DomElementInfo[], extra: Partial<PageObservation> = {}) =>
  ({ documentId: "doc", url: "https://example.test", title: "Page", text: "Text", elements, ...extra }) as PageObservation;

describe("page change", () => {
  const section = button("el-1", "Contract Management");
  const role = button("el-2", "Contract Administrator");

  it("shows that a click closed a section", () => {
    expect(describePageChange(page([section, role]), page([section]))).toContain(
      'controls that are gone: "Contract Administrator"',
    );
  });

  it("shows a renamed control and says when nothing changed", () => {
    expect(
      describePageChange(page([button("el-3", "Next: Workflows")]), page([button("el-3", "Next: Challenges")])),
    ).toContain('"Next: Challenges" (was "Next: Workflows")');
    expect(describePageChange(page([section]), page([section]))).toContain("looks the same");
  });

  it("does not compare lists that leave out controls", () => {
    const partial = { interactiveElementCount: 900 };
    expect(describePageChange(page([section], partial), page([role], partial))).not.toContain("controls");
  });
});
