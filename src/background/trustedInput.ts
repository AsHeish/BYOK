import { KEY_CODES } from "../shared/keys";
import type { TrustedInput } from "../shared/types";
import { sleep, withPageTimeout } from "./chromeAsync";

// The browser shows a bar while the debugger is attached, which moves the page.
const ATTACH_LAYOUT_DELAY_MS = 300;
// Maps each tab to the window whose task attached it.
const attachedTabs = new Map<number, number | undefined>();

export function registerTrustedInput(onCancelled: (windowId: number | undefined) => void): void {
  chrome.debugger?.onDetach.addListener(({ tabId }, reason) => {
    if (tabId === undefined || !attachedTabs.has(tabId)) return;
    const windowId = attachedTabs.get(tabId);
    attachedTabs.delete(tabId);
    if (reason === "canceled_by_user") onCancelled(windowId);
  });
}

// Must run before the page reports positions, because attaching moves the page.
export async function attachTrustedInput(tabId: number, windowId: number | undefined): Promise<void> {
  if (attachedTabs.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, "1.3");
  attachedTabs.set(tabId, windowId);
  await sleep(ATTACH_LAYOUT_DELAY_MS);
}

export async function detachTrustedInput(windowId: number | undefined): Promise<void> {
  const tabIds = [...attachedTabs].filter(([, owner]) => owner === windowId).map(([tabId]) => tabId);
  tabIds.forEach((tabId) => attachedTabs.delete(tabId));
  await Promise.all(tabIds.map((tabId) => chrome.debugger.detach({ tabId }).catch(() => undefined)));
}

export async function sendTrustedInput(tabId: number, input: TrustedInput): Promise<void> {
  const send = (method: string, params: Record<string, unknown>) =>
    withPageTimeout(tabId, chrome.debugger.sendCommand({ tabId }, method, params));

  if (input.kind === "text") {
    await send("Input.insertText", { text: input.text });
    return;
  }

  if (input.kind === "key") {
    const key = input.key === "Shift+Tab" ? "Tab" : input.key;
    const event = {
      key,
      code: key,
      windowsVirtualKeyCode: KEY_CODES[key],
      modifiers: input.key === "Shift+Tab" ? 8 : 0,
    };
    await send("Input.dispatchKeyEvent", key === "Enter"
      ? { ...event, type: "keyDown", text: "\r" }
      : { ...event, type: "rawKeyDown" });
    await send("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
    return;
  }

  // Input positions ignore the zoom level, unlike positions measured inside the page.
  const zoom = await chrome.tabs.getZoom(tabId).catch(() => 1);
  const point = { x: input.x * zoom, y: input.y * zoom };
  await send("Input.dispatchMouseEvent", { ...point, type: "mouseMoved" });
  if (input.kind === "hover") return;
  await send("Input.dispatchMouseEvent", { ...point, type: "mousePressed", button: "left", buttons: 1, clickCount: 1 });
  await send("Input.dispatchMouseEvent", { ...point, type: "mouseReleased", button: "left", buttons: 0, clickCount: 1 });
}
