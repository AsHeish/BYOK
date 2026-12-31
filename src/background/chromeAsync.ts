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

const PAGE_TIMEOUT_MS = 30_000;
const pageDeadlines = new Map<number, Set<() => void>>();

// A browser dialog, a hung script or a sleeping tab keeps the page from ever answering.
export function withPageTimeout<T>(
  tabId: number,
  work: Promise<T>,
  timeoutMs = PAGE_TIMEOUT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadlines = pageDeadlines.get(tabId) || new Set<() => void>();
    pageDeadlines.set(tabId, deadlines);
    const clear = () => {
      clearTimeout(timer);
      deadlines.delete(clear);
      if (!deadlines.size && pageDeadlines.get(tabId) === deadlines) pageDeadlines.delete(tabId);
    };
    const timer = setTimeout(() => {
      clear();
      reject(new Error(
        `The page stopped responding for ${Math.round(timeoutMs / 1000)} seconds. Check the tab for an open browser dialog, or reload it.`,
      ));
    }, timeoutMs);
    deadlines.add(clear);
    work.then(resolve, reject).finally(clear);
  });
}

// The user can take any time to review a form, so the actions waiting for that must not expire.
export function holdPageTimeouts(tabId: number): void {
  for (const clear of [...(pageDeadlines.get(tabId) || [])]) clear();
}

export function sendTabMessage<T>(
  tabId: number,
  message: BackgroundToContentMessage,
  frameId = 0,
  timeoutMs?: number,
): Promise<T> {
  return withPageTimeout(tabId, new Promise<T>((resolve, reject) => {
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
  }), timeoutMs);
}

export async function tryInjectContentScript(tabId: number, frameId = 0): Promise<void> {
  await withPageTimeout(tabId, chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    files: ["content.js"]
  }));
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
