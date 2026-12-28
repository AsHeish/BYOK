import { useEffect, useState } from "react";

export interface ActivePage {
  title: string;
  // Undefined for browser pages and other pages that the agent cannot use.
  host?: string;
}

// Follows the tab the user is looking at, because the next task will run there.
export function useActivePage(): ActivePage | undefined {
  const [page, setPage] = useState<ActivePage>();

  useEffect(() => {
    if (!chrome.tabs?.query) return;
    let mounted = true;
    const refresh = () =>
      void chrome.tabs.query({ active: true, currentWindow: true })
        .then(([tab]) => {
          if (mounted) setPage(tab && describeTab(tab));
        })
        .catch(() => undefined);
    const onUpdated = (_tabId: number, change: { title?: string; url?: string }) => {
      if (change.title || change.url) refresh();
    };
    refresh();
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      mounted = false;
      chrome.tabs.onActivated.removeListener(refresh);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, []);

  return page;
}

function describeTab(tab: chrome.tabs.Tab): ActivePage {
  const url = /^https?:/.test(tab.url || "") ? new URL(tab.url!) : undefined;
  return { title: tab.title || url?.hostname || "", host: url?.hostname };
}
