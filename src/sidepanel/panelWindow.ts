let panelWindowId: number | undefined;

// Must finish before the app renders, because every message names the window of its panel.
export async function loadPanelWindow(): Promise<void> {
  panelWindowId = (await chrome.windows.getCurrent()).id;
}

export function getPanelWindowId(): number | undefined {
  return panelWindowId;
}

// Extension messages reach the panels of all windows.
export function isForThisWindow(windowId: number | undefined): boolean {
  return windowId === undefined || panelWindowId === undefined || windowId === panelWindowId;
}
