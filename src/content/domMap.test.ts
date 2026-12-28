// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkWaitCondition,
  getDocumentId,
  getElementFingerprint,
  getFormStateFingerprint,
  isSensitiveElement,
  observePage,
} from "./domMap";
import * as domMap from "./domMap";
import { executeAction } from "./actions";
import { guardObservedAction } from "../background/safety";

describe("configurable observation collection", () => {
  afterEach(() => {
    observePage(4000);
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("collects more than 80 controls and expands text with the user budget", () => {
    document.body.innerHTML = `<p>${"page text ".repeat(3000)}</p>${Array.from({ length: 100 }, (_, index) => `<button>Action ${index}</button>`).join("")}`;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 10,
      y: 10,
      top: 10,
      left: 10,
      right: 110,
      bottom: 40,
      width: 100,
      height: 30,
      toJSON() {},
    });
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
      { width: 100, height: 30 },
    ] as unknown as DOMRectList);
    const small = observePage(1000);
    const large = observePage(16000);
    expect(large.elements).toHaveLength(100);
    expect(small.text.length).toBeLessThanOrEqual(4000);
    expect(large.text.length).toBeGreaterThan(10000);
  });
});

describe("question context", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(10, 10, 100, 30),
    );
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
      { width: 100, height: 30 },
    ] as unknown as DOMRectList);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  function field(name: string) {
    return observePage().elements.find((element) => element.name === name);
  }

  it("links each field to the nearest question before it", () => {
    document.body.innerHTML = `
      <section><p>Problem Statement 1</p><p>Capital of France?</p><input name="first" /></section>
      <section><p><b>Problem</b>
        Statement&nbsp;2</p><p>Capital of Spain?</p><input name="second" /></section>`;

    expect(field("first")).toMatchObject({
      questionNumber: "1",
      context: "Problem Statement 1Capital of France? Field: first",
    });
    expect(field("second")).toMatchObject({
      questionNumber: "2",
      context: "Problem Statement 2Capital of Spain? Field: second",
    });
  });

  it("finds a question that only appears inside a shadow root", () => {
    const host = document.createElement("section");
    document.body.append(host);
    host.attachShadow({ mode: "open" }).innerHTML =
      '<p>Problem Statement 7</p><input name="shadow-field" />';

    expect(field("shadow-field")?.questionNumber).toBe("7");
  });

  it("notices a question added after an earlier observation", () => {
    document.body.innerHTML = '<p>Loading</p><input name="answer" />';
    expect(field("answer")?.questionNumber).toBeUndefined();

    document.querySelector("p")!.textContent = "Problem Statement 3";
    expect(field("answer")?.questionNumber).toBe("3");
  });

  it("skips the search when nothing on the page mentions a question", () => {
    const createRange = vi.spyOn(document, "createRange");
    document.body.innerHTML =
      '<p>Problem Statement</p><label>Name <input name="plain" /></label>';

    expect(field("plain")).toBeDefined();
    expect(field("plain")?.context).toBeUndefined();
    expect(createRange).not.toHaveBeenCalled();
  });
});

describe("sensitive control detection", () => {
  it.each([
    '<input type="password" />',
    '<input autocomplete="one-time-code" />',
    '<input autocomplete="section-payment cc-number" />',
    '<textarea name="apiKey"></textarea>',
    '<div role="textbox"><input name="private_key" /></div>',
  ])("identifies sensitive control values for redaction: %s", (markup) => {
    document.body.innerHTML = markup;
    expect(
      isSensitiveElement(document.body.firstElementChild as HTMLElement),
    ).toBe(true);
  });

  it("keeps ordinary search and user-staged upload controls available", () => {
    document.body.innerHTML =
      '<input type="search" aria-label="Search repositories" /><input type="file" />';
    expect(
      Array.from(document.body.children).map((element) =>
        isSensitiveElement(element as HTMLElement),
      ),
    ).toEqual([false, false]);
  });
});

describe("DOM settlement signature", () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main>
        <input id="name" value="" />
        <input id="approved" type="checkbox" />
        <select id="priority">
          <option value="low">Low</option>
          <option value="high">High</option>
        </select>
        <button id="submit">Submit</button>
      </main>
    `;
  });

  it("changes when form state changes without changing text or element count", () => {
    const initialText = document.body.textContent;
    const initialElementCount = document.querySelectorAll("*").length;
    const signatures = [signature()];

    (document.querySelector("#name") as HTMLInputElement).value = "Ashish";
    signatures.push(signature());

    (document.querySelector("#approved") as HTMLInputElement).checked = true;
    signatures.push(signature());

    (document.querySelector("#priority") as HTMLSelectElement).value = "high";
    signatures.push(signature());

    (document.querySelector("#submit") as HTMLButtonElement).disabled = true;
    signatures.push(signature());

    expect(document.body.textContent).toBe(initialText);
    expect(document.querySelectorAll("*")).toHaveLength(initialElementCount);
    expect(new Set(signatures).size).toBe(signatures.length);
  });

  it("detects state changes inside an open shadow root", () => {
    const host = document.createElement("section");
    document.body.append(host);
    const shadowRoot = host.attachShadow({ mode: "open" });
    shadowRoot.innerHTML = '<input id="shadow-input" value="" />';
    const initialTopLevelCount = document.querySelectorAll("*").length;
    const before = signature();

    (shadowRoot.querySelector("#shadow-input") as HTMLInputElement).value =
      "updated";
    const after = signature();

    expect(document.querySelectorAll("*")).toHaveLength(initialTopLevelCount);
    expect(after).not.toBe(before);
  });
});

function signature(): string {
  return checkWaitCondition({ condition: "dom_stable" }).signature;
}

describe("guarded content execution", () => {
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollIntoView",
  );
  const originalRangeRect = Object.getOwnPropertyDescriptor(
    Range.prototype,
    "getBoundingClientRect",
  );
  beforeEach(() => {
    vi.stubGlobal(
      "PointerEvent",
      class extends PointerEvent {
        constructor(type: string, init?: PointerEventInit) {
          super(type, { ...init, view: null });
        }
      },
    );
    vi.stubGlobal(
      "MouseEvent",
      class extends MouseEvent {
        constructor(type: string, init?: MouseEventInit) {
          super(type, { ...init, view: null });
        }
      },
    );
    document.body.innerHTML =
      '<button id="search" style="opacity:1">Search</button><input id="query" style="opacity:1" />';
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 10,
      y: 10,
      top: 10,
      left: 10,
      right: 110,
      bottom: 40,
      width: 100,
      height: 30,
      toJSON() {},
    });
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
      { width: 100, height: 30 },
    ] as unknown as DOMRectList);
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => document.querySelector("#search")!.getBoundingClientRect(),
    });
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => document.querySelector("#search"),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "elementFromPoint");
    if (originalScrollIntoView)
      Object.defineProperty(
        HTMLElement.prototype,
        "scrollIntoView",
        originalScrollIntoView,
      );
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    if (originalRangeRect)
      Object.defineProperty(
        Range.prototype,
        "getBoundingClientRect",
        originalRangeRect,
      );
    else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  });

  function action() {
    const observation = observePage();
    const target = observation.elements.find(
      (element) => element.text === "Search",
    )!;
    expect(target).toBeDefined();
    expect(observation.documentId).toBe(getDocumentId());
    expect(target.fingerprint).toBe(
      getElementFingerprint(document.querySelector("#search")!),
    );
    const guarded = guardObservedAction(
      { type: "click", elementId: target.id },
      observation,
    );
    expect(guarded?.guard).toBeDefined();
    return guarded!;
  }

  it("executes once and rejects replay", async () => {
    const guarded = action();
    const click = vi.fn();
    document.querySelector("#search")!.addEventListener("click", click);
    expect((await executeAction(guarded)).ok).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    expect(await executeAction(guarded)).toMatchObject({
      ok: false,
      notExecuted: true,
    });
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("rejects changed form values even outside the target's parent", async () => {
    const guarded = action();
    const before = getFormStateFingerprint();
    (document.querySelector("#query") as HTMLInputElement).value = "changed";
    expect(getFormStateFingerprint()).not.toBe(before);
    expect(await executeAction(guarded)).toMatchObject({
      ok: false,
      notExecuted: true,
      message: expect.stringContaining("Form values changed"),
    });
  });

  it("rejects covered and replaced targets without heuristic remapping", async () => {
    const guarded = action();
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => document.body,
    });
    expect(await executeAction(guarded)).toMatchObject({
      ok: false,
      notExecuted: true,
      message: expect.stringContaining("covered"),
    });
    document.querySelector("#search")!.outerHTML =
      '<button id="search">Search</button>';
    expect(await executeAction(guarded)).toMatchObject({
      ok: false,
      notExecuted: true,
      message: expect.stringContaining("target"),
    });
  });

  it("scrolls a target hidden by an inner panel or sticky bar into view and then clicks it once", async () => {
    const guarded = action();
    const target = document.querySelector("#search") as HTMLElement;
    let scrolled = false;
    const scrollIntoView = vi.fn(() => {
      scrolled = true;
    });
    Object.defineProperty(target, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => (scrolled ? target : document.body),
    });
    const click = vi.fn();
    target.addEventListener("click", click);
    expect((await executeAction(guarded)).ok).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "center",
      inline: "nearest",
      behavior: "instant",
    });
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("names the covering element when scrolling does not uncover the target", async () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div id="sticky-bar" class="footer fixed extra" role="toolbar">Submit   quiz</div>',
    );
    const guarded = action();
    const click = vi.fn();
    document.querySelector("#search")!.addEventListener("click", click);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => document.querySelector("#sticky-bar"),
    });
    expect(await executeAction(guarded)).toMatchObject({
      ok: false,
      notExecuted: true,
      message:
        'The selected target is covered by <div#sticky-bar.footer.fixed role=toolbar> "Submit quiz" at (60, 25), even after scrolling it into view.',
    });
    expect(click).not.toHaveBeenCalled();
  });

  it.each(["radio", "checkbox"])(
    "clicks a %s when its associated label covers the control",
    async (type) => {
      document.body.insertAdjacentHTML(
        "beforeend",
        `<div><input id="answer" type="${type}" style="opacity:1" /><label for="answer" style="opacity:1"><span id="choice-text">Option A</span></label></div>`,
      );
      const control = document.querySelector("#answer") as HTMLInputElement;
      const observation = observePage();
      const target = observation.elements.find(
        (element) => element.type === type,
      )!;
      expect(target).toBeDefined();
      const guarded = guardObservedAction(
        { type: "click", elementId: target.id },
        observation,
      )!;
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: () => document.querySelector("#choice-text"),
      });
      const clicks = vi.fn();
      control.addEventListener("click", clicks);
      expect((await executeAction(guarded)).ok).toBe(true);
      expect(control.checked).toBe(true);
      expect(clicks).toHaveBeenCalledTimes(1);
      expect(await executeAction(guarded)).toMatchObject({
        ok: false,
        notExecuted: true,
      });
      expect(clicks).toHaveBeenCalledTimes(1);
    },
  );

  it("uses the visible label when a radio's native input becomes transparent", async () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      '<label id="answer-label" style="opacity:1"><input id="answer" type="radio" style="opacity:1" /><span id="choice-text">Option A</span></label>',
    );
    const control = document.querySelector("#answer") as HTMLInputElement;
    const observation = observePage();
    const target = observation.elements.find(
      (element) => element.type === "radio",
    )!;
    expect(target).toBeDefined();
    const guarded = guardObservedAction(
      { type: "click", elementId: target.id },
      observation,
    )!;
    control.style.opacity = "0";
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => document.querySelector("#choice-text"),
    });
    expect((await executeAction(guarded)).ok).toBe(true);
    expect(control.checked).toBe(true);
  });

  it("does not mistake another radio's label for the selected radio's click surface", async () => {
    document.body.insertAdjacentHTML(
      "beforeend",
      '<input id="answer" type="radio" name="choice" style="opacity:1" /><label for="answer">Option A</label><input id="other-answer" type="radio" name="choice" style="opacity:1" /><label for="other-answer"><span id="other-text">Option B</span></label>',
    );
    const observation = observePage();
    const target = observation.elements.find(
      (element) =>
        element.type === "radio" && element.label?.includes("Option A"),
    )!;
    expect(target).toBeDefined();
    const guarded = guardObservedAction(
      { type: "click", elementId: target.id },
      observation,
    )!;
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => document.querySelector("#other-text"),
    });
    expect(await executeAction(guarded)).toMatchObject({
      ok: false,
      notExecuted: true,
      message: expect.stringContaining("covered"),
    });
    expect(
      (document.querySelector("#answer") as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (document.querySelector("#other-answer") as HTMLInputElement).checked,
    ).toBe(false);
  });

  it.each(["PageUp", "PageDown"] as const)(
    "%s scrolls the selected panel without moving focus",
    async (key) => {
      const container = document.createElement("div");
      container.scrollTop = 500;
      Object.defineProperties(container, {
        clientHeight: { value: 240 },
        scrollHeight: { value: 2000 },
        scrollBy: {
          value: vi.fn((options: ScrollToOptions) => {
            container.scrollTop += options.top || 0;
          }),
        },
      });
      vi.spyOn(domMap, "getScrollContainer").mockReturnValue(container);
      const field = document.querySelector("#query") as HTMLInputElement;
      field.focus();
      const result = await executeAction({ type: "press_key", key });
      expect(result.ok).toBe(true);
      expect(container.scrollTop).toBe(key === "PageUp" ? 320 : 680);
      expect(result.message).toContain(
        key === "PageUp" ? "Scrolled up" : "Scrolled down",
      );
      expect(document.activeElement).toBe(field);
    },
  );

  it("does not substitute Tab for missing or unsupported keys", async () => {
    const field = document.querySelector("#query") as HTMLInputElement;
    field.focus();
    expect(await executeAction({ type: "press_key" })).toMatchObject({
      ok: false,
      notExecuted: true,
    });
    expect(
      await executeAction({ type: "press_key", text: "UnknownKey" }),
    ).toMatchObject({ ok: false, notExecuted: true });
    expect(document.activeElement).toBe(field);
  });

  it("keeps focus on an already-filled field instead of silently pressing Tab", async () => {
    const field = document.querySelector("#query") as HTMLInputElement;
    field.value = "existing answer";
    const observation = observePage();
    const element = observation.elements.find(
      (entry) => entry.tag === "input",
    )!;
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => field,
    });
    const guarded = guardObservedAction(
      { type: "fill", elementId: element.id, text: "replacement" },
      observation,
    )!;
    const result = await executeAction(guarded);
    expect(result.ok).toBe(true);
    expect(field.value).toBe("existing answer");
    expect(document.activeElement).toBe(field);
    expect(result.message).toContain("No automatic Tab");
  });

  it("scrolls a validated offscreen target into view before clicking", async () => {
    const guarded = action();
    const target = document.querySelector("#search") as HTMLElement;
    const inView = target.getBoundingClientRect();
    let visible = false;
    vi.spyOn(target, "getBoundingClientRect").mockImplementation(() =>
      visible ? inView : { ...inView, top: 2000, bottom: 2030, y: 2000 },
    );
    Object.defineProperty(target, "scrollIntoView", {
      configurable: true,
      value: vi.fn(() => {
        visible = true;
      }),
    });
    const click = vi.fn();
    target.addEventListener("click", click);
    expect((await executeAction(guarded)).ok).toBe(true);
    expect(visible).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
  });
});

describe("describing only what fits the prompt", () => {
  afterEach(() => {
    observePage(4000);
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("caps described elements, keeps choices and leaves the rest addressable", () => {
    document.body.innerHTML = `${Array.from({ length: 900 }, (_, index) => `<button>Action ${index}</button>`).join("")}<input type="checkbox" aria-label="Last choice">`;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 10, y: 10, top: 10, left: 10, right: 110, bottom: 40, width: 100, height: 30, toJSON() {},
    });
    const page = observePage(4000);
    expect(page.interactiveElementCount).toBe(901);
    expect(page.elements).toHaveLength(534);
    expect(page.elements.some((element) => element.label === "Last choice")).toBe(true);
    const described = new Set(page.elements.map((element) => element.id));
    const last = document.querySelectorAll("button")[899];
    const all = Array.from({ length: 20000 }, (_, index) => `el-${index + 1}`);
    const lastId = all.find((id) => domMap.getMappedElement(id) === last);
    expect(lastId).toBeDefined();
    expect(described.has(lastId!)).toBe(false);
  });
});
