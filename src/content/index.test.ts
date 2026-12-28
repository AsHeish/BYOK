// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BackgroundToContentMessage, ContentActionResult } from "../shared/types";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  send: vi.fn(),
  getTarget: vi.fn(),
  state: vi.fn(),
}));

vi.mock("./actions", () => ({
  executeAction: mocks.execute,
  getDeepActiveElement: () => document.activeElement,
  getPointTarget: () => ({ element: document.querySelector("button") }),
}));
vi.mock("./domMap", () => ({
  getMappedElement: mocks.getTarget,
  getElementFingerprint: () => "button",
  getFormStateFingerprint: mocks.state,
}));

let receive: (message: BackgroundToContentMessage, sender: unknown, reply: (result: ContentActionResult) => void) => void;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("chrome", { runtime: {
    onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
    sendMessage: mocks.send,
  } });
  await import("./index");
  document.body.innerHTML = '<form><input name="city" value="London"><input type="password" value="secret"><button>Send</button></form>';
  mocks.getTarget.mockReturnValue(document.querySelector("button"));
  mocks.state.mockReturnValue("stable");
  mocks.execute.mockReturnValue({ ok: true, message: "Clicked" });
});

function click(askBeforeSending = true) {
  return new Promise<ContentActionResult>(resolve => receive({
    type: "CONTENT_EXECUTE",
    askBeforeSending,
    action: { type: "click", elementId: "button" }
  }, {}, resolve));
}

describe("agent form review", () => {
  it("shows visible values, masks passwords and executes only after approval", async () => {
    let approve!: (approved: boolean) => void;
    mocks.send.mockReturnValueOnce(new Promise(resolve => { approve = resolve; }));
    const result = click();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.send.mock.calls[0][0].fields).toContain("city: London");
    expect(JSON.stringify(mocks.send.mock.calls[0])).not.toContain("secret");
    approve(true);
    expect((await result).ok).toBe(true);
    expect(mocks.execute).toHaveBeenCalledOnce();
  });

  it("blocks a cancelled send and a form that changed during review", async () => {
    mocks.send.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await click()).ok).toBe(false);
    mocks.state.mockReturnValueOnce("previous");
    expect((await click()).ok).toBe(false);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("lets the agent retry when only the form changed, but not after Cancel", async () => {
    mocks.send.mockResolvedValueOnce(true);
    mocks.state.mockReturnValueOnce("previous");
    expect(await click()).toMatchObject({ ok: false, recoverable: true, notExecuted: true });
    mocks.send.mockResolvedValueOnce(false);
    expect((await click()).recoverable).toBeUndefined();
  });

  it("reviews a form inside an embedded frame", async () => {
    document.body.innerHTML = "<iframe></iframe>";
    const frame = document.querySelector("iframe")!.contentDocument!;
    frame.body.innerHTML = '<form><input name="city" value="Paris"><input type="password" value="secret"><button>Go</button></form>';
    mocks.getTarget.mockReturnValue(frame.querySelector("button"));
    mocks.send.mockResolvedValueOnce(false);
    expect((await click()).ok).toBe(false);
    expect(mocks.send.mock.calls[0][0].fields).toEqual(["city: Paris", "password: [hidden]"]);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it.each([
    ["Enter in a form", { type: "press_key", key: "Enter", elementId: "field" }, "input"],
    ["Enter in a chat box without a form", { type: "press_key", key: "Enter", elementId: "field" }, "textarea"],
    ["a click by position", { type: "click_at", x: 1, y: 1 }, "button"],
  ] as const)("reviews %s", async (_name, action, selector) => {
    document.body.insertAdjacentHTML("beforeend", '<textarea aria-label="Message">Hello team</textarea>');
    mocks.getTarget.mockReturnValue(document.querySelector(selector));
    mocks.send.mockResolvedValueOnce(false);
    const result = await new Promise<ContentActionResult>(resolve =>
      receive({ type: "CONTENT_EXECUTE", askBeforeSending: true, action }, {}, resolve));
    expect(result.ok).toBe(false);
    expect(mocks.execute).not.toHaveBeenCalled();
    if (selector === "textarea") expect(mocks.send.mock.calls[0][0].fields).toEqual(["Message: Hello team"]);
  });

  it("respects the setting when review is turned off", async () => {
    expect((await click(false)).ok).toBe(true);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
