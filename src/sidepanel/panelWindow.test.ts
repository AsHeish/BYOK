import { afterEach, expect, it, vi } from "vitest";
import { getPanelWindowId, isForThisWindow, loadPanelWindow } from "./panelWindow";

afterEach(() => vi.unstubAllGlobals());

it("ignores messages for the panel of another window", async () => {
  vi.stubGlobal("chrome", { windows: { getCurrent: vi.fn().mockResolvedValue({ id: 7 }) } });
  await loadPanelWindow();
  expect(getPanelWindowId()).toBe(7);
  expect(isForThisWindow(7)).toBe(true);
  expect(isForThisWindow(8)).toBe(false);
  expect(isForThisWindow(undefined)).toBe(true);
});
