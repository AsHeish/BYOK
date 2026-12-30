import type { BackgroundToContentMessage } from "../shared/types";

export function getActiveTab(windowId?: number): Promise<chrome.tabs.Tab | undefined> {
  return new Promise((resolve, reject) => {
    const scope = windowId === undefined ? { currentWindow: true } : { windowId };
    chrome.tabs.query({ active: true, ...scope }, (tabs) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve(tabs[0]);
    });
  });
}

export function sendTabMessage<T>(
  tabId: number,
  message: BackgroundToContentMessage,
  frameId = 0
): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, { frameId }, (response: T | undefined) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      if (!response) {
        reject(new Error("The page did not return a response."));
        return;
      }
      resolve(response);
    });
  });
}

export async function tryInjectContentScript(tabId: number, frameId = 0): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    files: ["content.js"]
  });
}

export function notifySidePanel(message: unknown): void {
  chrome.runtime.sendMessage(message, () => {
    // It is normal for this to fail when the side panel is closed.
    void chrome.runtime.lastError;
  });
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
