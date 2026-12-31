// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction } from "./actions";
import { observePage } from "./domMap";
import { findInPage } from "./findInPage";

beforeEach(() => {
  document.body.innerHTML = `
    <p>Intro text</p>
    <div style="display:none">Refund hidden</div>
    <p id="first">The <b>refund</b> window is 30 days.</p>
    <p id="second">Refund requests go to support.</p>`;
});

describe("findInPage", () => {
  it("counts visible matches and picks one by number", () => {
    const match = findInPage("refund", 2)!;
    expect(match.total).toBe(2);
    expect(match.element.id).toBe("second");
    expect(match.context).toContain("30 days");
    expect(match.context).not.toContain("hidden");
  });

  it("matches words split by inline tags", () => {
    expect(findInPage("refund window")!.total).toBe(1);
  });

  it("returns nothing for absent text", () => {
    expect(findInPage("warranty")).toBeUndefined();
  });

  it("scrolls to the match", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const result = await executeAction({
      type: "find_in_page",
      text: "support",
    });
    expect(result.ok).toBe(true);
    expect(result.message).toContain("match 1 of 1");
    expect(scroll).toHaveBeenCalled();
  });
});

describe("a list of courses with repeated buttons", () => {
  const row = (title: string, url: string) =>
    `<li><div>${title}</div><div>${url}</div><span><button>Assign</button></span></li>`;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(10, 10, 100, 30),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("puts titles before web addresses", () => {
    document.body.innerHTML = `<ul>
      ${row("Azure SQL", "https://skillupwithlevelup.com/course/1")}
      ${row("SkillUp: Fabric", "https://example.com/2")}</ul>`;
    expect(findInPage("skillup")).toMatchObject({
      total: 2,
      outsideUrls: 1,
      line: "SkillUp: Fabric",
    });
    expect(findInPage("skillup", 2)!.line).toContain("https://");
    expect(findInPage("skillupwithlevelup.com")!.outsideUrls).toBe(0);
  });

  it("says when only web addresses match", async () => {
    document.body.innerHTML = `<ul>${row("Azure SQL", "https://skillup.com/1")}</ul>`;
    const result = await executeAction({
      type: "find_in_page",
      text: "skillup",
    });
    expect(result.message).toContain("Every match is inside a web address");
    expect(result.matchedElementId).toBeUndefined();
  });

  it("returns an ID that clicks the found title", async () => {
    // The jsdom versions reject the window that vitest provides.
    for (const name of ["PointerEvent", "MouseEvent"])
      vi.stubGlobal(name, class extends Event {});
    document.body.innerHTML =
      '<div id="title" style="cursor:pointer">SkillUp goals</div><p>Other</p>';
    const clicked = vi.fn();
    document.querySelector("#title")!.addEventListener("click", clicked);
    const found = await executeAction({ type: "find_in_page", text: "skillup" });
    expect(
      found.observation!.elements.map((element) => element.id),
    ).toContain(found.matchedElementId);

    const result = await executeAction({
      type: "click",
      elementId: found.matchedElementId,
    });
    expect(result.ok).toBe(true);
    expect(clicked).toHaveBeenCalled();
  });

  it("names the row of each repeated button", () => {
    document.body.innerHTML = `<button>Save</button><ul>
      ${row("Azure SQL", "https://example.com/1")}
      ${row("SkillUp: Fabric", "https://example.com/2")}</ul>`;
    const buttons = observePage().elements.filter(
      (element) => element.tag === "button",
    );
    const assign = buttons.filter((element) => element.text === "Assign");
    expect(assign[0].nearbyText).toContain("Azure SQL");
    expect(assign[0].nearbyText).not.toContain("SkillUp");
    expect(assign[1].nearbyText).toContain("SkillUp: Fabric");
    expect(
      buttons.find((element) => element.text === "Save")!.nearbyText,
    ).toBeUndefined();
  });
});
