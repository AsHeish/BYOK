// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observePage } from "./domMap";
import { executeAction } from "./actions";

function idOf(selector: string): string {
  const element = document.querySelector(selector)!;
  const marker = `marker-${Math.random()}`;
  element.setAttribute("aria-label", marker);
  return observePage().elements.find((entry) => entry.label === marker)!.id;
}

beforeEach(() => {
  // jsdom rejects the window that Vitest exposes as an event's view.
  for (const name of ["PointerEvent", "MouseEvent"] as const) {
    const Original = window[name];
    vi.stubGlobal(name, class extends Original {
      constructor(type: string, init: MouseEventInit = {}) {
        super(type, { ...init, view: null });
      }
    });
  }
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 100, 30));
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ width: 100, height: 30 }] as unknown as DOMRectList);
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("keys", () => {
  it("submits a form with Enter", async () => {
    document.body.innerHTML = '<form><input name="q" value="cats"></form>';
    const submit = vi.fn((event: Event) => event.preventDefault());
    document.querySelector("form")!.addEventListener("submit", submit);
    expect((await executeAction({ type: "press_key", key: "Enter", elementId: idOf("input") })).ok).toBe(true);
    expect(submit).toHaveBeenCalledOnce();
  });

  it("does not submit when the page handles Enter itself", async () => {
    document.body.innerHTML = '<form><input name="q" value="cats"></form>';
    const submit = vi.fn((event: Event) => event.preventDefault());
    document.querySelector("form")!.addEventListener("submit", submit);
    document.querySelector("input")!.addEventListener("keydown", (event) => event.preventDefault());
    await executeAction({ type: "press_key", key: "Enter", elementId: idOf("input") });
    expect(submit).not.toHaveBeenCalled();
  });

  it("moves through a list with the arrow keys", async () => {
    document.body.innerHTML = "<select><option>A</option><option disabled>B</option><option>C</option></select>";
    await executeAction({ type: "press_key", key: "ArrowDown", elementId: idOf("select") });
    expect(document.querySelector("select")!.value).toBe("C");
  });

  it("sends Escape to the page", async () => {
    document.body.innerHTML = "<button>Menu</button>";
    const keys: string[] = [];
    document.addEventListener("keydown", (event) => keys.push(event.key), { once: true });
    await executeAction({ type: "press_key", key: "Escape", elementId: idOf("button") });
    expect(keys).toEqual(["Escape"]);
  });
});

describe("changing values", () => {
  it("replaces a filled field only when asked", async () => {
    document.body.innerHTML = '<input value="old">';
    const elementId = idOf("input");
    await executeAction({ type: "fill", elementId, text: "new" });
    expect(document.querySelector("input")!.value).toBe("old");
    await executeAction({ type: "fill", elementId, text: "new", replace: true });
    expect(document.querySelector("input")!.value).toBe("new");
    await executeAction({ type: "fill", elementId, text: "", replace: true });
    expect(document.querySelector("input")!.value).toBe("");
  });

  it("unticks a checkbox only when asked and reports one change", async () => {
    document.body.innerHTML = '<input type="checkbox" checked>';
    const box = document.querySelector("input")!;
    const changed = vi.fn();
    box.addEventListener("change", changed);
    const elementId = idOf("input");
    expect((await executeAction({ type: "click", elementId })).message).toContain("checked=false");
    expect(box.checked).toBe(true);
    await executeAction({ type: "click", elementId, checked: false });
    expect(box.checked).toBe(false);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("refuses to untick a radio option", async () => {
    document.body.innerHTML = '<input type="radio" checked>';
    expect(await executeAction({ type: "click", elementId: idOf("input"), checked: false })).toMatchObject({ ok: false, recoverable: true });
  });

  it("does not turn a switch back when it already has the wanted state", async () => {
    document.body.innerHTML = '<div role="switch" aria-checked="false" tabindex="0">Alerts</div>';
    const clicked = vi.fn();
    document.querySelector("div")!.addEventListener("click", clicked);
    await executeAction({ type: "click", elementId: idOf("div"), checked: false });
    expect(clicked).not.toHaveBeenCalled();
  });
});

describe("pointing", () => {
  it("hovers an element and its ancestors", async () => {
    document.body.innerHTML = "<nav><button>Products</button></nav>";
    const entered = vi.fn();
    document.querySelector("nav")!.addEventListener("mouseenter", entered);
    expect((await executeAction({ type: "hover", elementId: idOf("button") })).ok).toBe(true);
    expect(entered).toHaveBeenCalledOnce();
  });

  it("clicks at a position", async () => {
    document.body.innerHTML = "<canvas></canvas>";
    const canvas = document.querySelector("canvas")!;
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => canvas });
    const points: number[][] = [];
    canvas.addEventListener("click", (event) => points.push([event.clientX, event.clientY]));
    expect((await executeAction({ type: "click_at", x: 500, y: 250 })).ok).toBe(true);
    expect(points).toEqual([[innerWidth / 2, innerHeight / 4]]);
  });
});

describe("real input", () => {
  it("asks for the input instead of simulating it", async () => {
    document.body.innerHTML = "<button>Go</button><input>";
    const clicked = vi.fn();
    document.querySelector("button")!.addEventListener("click", clicked);
    expect((await executeAction({ type: "click", elementId: idOf("button") }, false, true)).trustedInput)
      .toEqual({ kind: "click", x: 60, y: 25 });
    expect(clicked).not.toHaveBeenCalled();
    expect((await executeAction({ type: "fill", elementId: idOf("input"), text: "hi" }, false, true)).trustedInput)
      .toEqual({ kind: "text", text: "hi" });
    expect((await executeAction({ type: "press_key", key: "Enter", elementId: idOf("input") }, false, true)).trustedInput)
      .toEqual({ kind: "key", key: "Enter" });
  });
});
