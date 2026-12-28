// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAction } from "../shared/types";

let reportRequests: (initiatorTypes: string[]) => void;
// The elements shown in the middle of the screen, from top to bottom.
let middle: Array<Element | null>;

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(10, 10, 100, 30),
  );
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      constructor(callback: (list: { getEntries(): unknown[] }) => void) {
        reportRequests = (initiatorTypes) =>
          callback({
            getEntries: () =>
              initiatorTypes.map((initiatorType) => ({ initiatorType })),
          });
      }
      observe() {}
    },
  );
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: (_x: number, y: number) =>
      middle[Math.floor((y / innerHeight) * middle.length)],
  });
  middle = [];
  history.replaceState({}, "", "/portal");
  document.body.innerHTML = `
    <h1 id="title">Portal</h1>
    <p id="timer">Time left 09:59</p>
    <p id="note">Old note</p>
    <div id="zone"></div>
    <button id="next" disabled>Next</button>
    <button id="go">Go</button>`;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "elementFromPoint");
  document.body.innerHTML = "";
});

function byId(id: string): HTMLElement {
  return document.getElementById(id)!;
}

// Tracks a click on "Go", applies the page's reaction and reads the evidence.
async function evidenceAfterClick(react: () => void) {
  const { observePage } = await import("./domMap");
  const settlement = await import("./settlement");
  const target = observePage().elements.find((element) => element.text === "Go");
  const action: AgentAction = { type: "click", elementId: target!.id };
  settlement.trackPageResponse(action);
  react();
  return settlement.readSettlementSignals("interaction").evidence;
}

describe("evidence that the page responded", () => {
  it.each<[string, () => void]>([
    ["new text", () => (byId("zone").textContent = "Saved")],
    ["an enabled button", () => byId("next").removeAttribute("disabled")],
    ["a new field", () => (byId("zone").innerHTML = "<input name='email'>")],
  ])("accepts %s", async (_name, react) => {
    expect(await evidenceAfterClick(react)).toBe("responded");
  });

  it.each<[string, () => void]>([
    ["nothing changes", () => undefined],
    ["only a countdown moves", () => (byId("timer").textContent = "Time left 09:58")],
    ["text only disappears", () => byId("note").remove()],
    ["existing text only moves", () => byId("zone").append(byId("note"))],
    ["only a tooltip opens", () => (byId("zone").innerHTML = "<p role='tooltip'>Runs it</p>")],
    ["the new text is hidden", () => (byId("zone").innerHTML = "<p style='display:none'>Saved</p>")],
  ])("does not accept it when %s", async (_name, react) => {
    expect(await evidenceAfterClick(react)).toBeUndefined();
  });

  it.each<[string, () => void]>([
    ["a spinner", () => (byId("zone").innerHTML = "<i class='ui-Spinner'></i>")],
    ["a spinner image", () => (byId("zone").innerHTML = "<img src='/ajax-loader.gif'>")],
    ["a busy region", () => (byId("zone").innerHTML = "<div aria-busy='true'></div>")],
    ["a progress bar", () => (byId("zone").innerHTML = "<i role='progressbar' aria-valuenow='10'></i>")],
    ["a loading message", () => (byId("zone").textContent = "Loading results")],
    ["a saving message", () => (byId("zone").textContent = "Saving changes…")],
    ["a disabled button", () => byId("go").setAttribute("disabled", "")],
    ["a relabeled button", () => (byId("go").textContent = "Submitting")],
    ["a new URL", () => history.pushState({}, "", "/portal/orders")],
  ])("keeps waiting while the page shows %s", async (_name, react) => {
    const evidence = await evidenceAfterClick(() => {
      byId("title").textContent = "Orders";
      react();
    });
    expect(evidence).toBeUndefined();
  });

  it.each<[string, () => Element[], string | undefined]>([
    ["goes blank", () => [byId("zone")], undefined],
    ["shows a small dialog", () => [byId("zone"), byId("go")], "responded"],
  ])("checks whether the middle of the screen %s", async (_name, show, expected) => {
    middle = [byId("note")];
    const evidence = await evidenceAfterClick(() => {
      byId("title").textContent = "Orders";
      middle = show();
    });
    expect(evidence).toBe(expected);
  });

  it("ignores spinners and progress bars from before the action", async () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      "<i class='page-loader'></i><i role='progressbar' aria-valuenow='30'></i>",
    );
    expect(
      await evidenceAfterClick(() => (byId("title").textContent = "Orders")),
    ).toBe("responded");
  });

  it("never reports evidence after an action that was not tracked", async () => {
    const settlement = await import("./settlement");
    settlement.trackPageResponse(undefined);
    byId("title").textContent = "Orders";
    expect(
      settlement.readSettlementSignals("interaction").evidence,
    ).toBeUndefined();
  });
});

describe("evidence that a new document is ready", () => {
  const MENU = "<nav><a href='/'>Home</a><a href='/orders'>Orders</a></nav>";
  const ARTICLE = "<p>First</p><p>Second</p><p>Third</p><p>Fourth</p>";
  const FORM = "<input><select></select><button><i></i></button><textarea></textarea>";

  it.each<[string, string, string, string | undefined]>([
    ["an article", ARTICLE, "p", "new-view"],
    ["a form", FORM, "input,select,i,textarea", "new-view"],
    ["a menu without content", `${MENU}<div></div>`, "div", undefined],
    ["a short message", `${"<div></div>".repeat(5)}<p>Welcome</p>${"<div></div>".repeat(4)}`, "div,p", undefined],
    ["hidden text", ARTICLE.replaceAll("<p", "<p style='visibility:hidden'"), "p", undefined],
    ["an article with a spinner", `${ARTICLE}<i class="spinner"></i>`, "p", undefined],
  ])("judges %s", async (_name, markup, shown, expected) => {
    document.body.innerHTML = markup;
    middle = [...document.querySelectorAll(shown)];
    const settlement = await import("./settlement");
    // An interaction without a tracked action means that the click loaded this document.
    for (const settlingAfter of ["navigation", "interaction"] as const) {
      expect(settlement.readSettlementSignals(settlingAfter).evidence).toBe(
        expected,
      );
    }
  });
});

describe("finished requests", () => {
  it("counts data and script requests but not images", async () => {
    const settlement = await import("./settlement");
    reportRequests(["fetch", "img", "xmlhttprequest", "script", "css"]);
    expect(
      settlement.readSettlementSignals("navigation").completedRequests,
    ).toBe(3);
  });
});
