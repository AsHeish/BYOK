// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatThread, RunReport } from "../../shared/types";
import { RunHistory } from "./RunHistory";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function thread(id: string, title: string, runId?: string): ChatThread {
  return {
    id, title, createdAt: 1, updatedAt: 1,
    messages: [{ id: `${id}-m`, role: "user", content: `About ${title}`, kind: "message", timestamp: 1, runId }],
  } as ChatThread;
}

const REPORT = {
  id: "run-1", task: "Book a room", status: "completed", startUrl: "https://hotel.test/", requirements: [],
  evidence: [], findings: [], usage: { totalTokens: 5 }, startedAt: 1, updatedAt: 2, endedAt: 2,
} as unknown as RunReport;

async function render(threads: ChatThread[], reports: RunReport[]) {
  await act(async () => root.render(<RunHistory threads={threads} reports={reports} running={false}
    onRerun={vi.fn()} onDelete={vi.fn()} onClear={vi.fn()} />));
}

function entries() {
  return Array.from(container.querySelectorAll(".past-thread")).map((element) => element.firstChild?.textContent);
}

async function filter(label: string) {
  const pill = Array.from(container.querySelectorAll("button")).find(({ textContent }) => textContent === label)!;
  await act(async () => pill.click());
}

describe("past tasks", () => {
  it("lists a task once and conversations without a task beside it", async () => {
    await render([thread("t1", "Hotel", "run-1"), thread("t2", "Question")], [REPORT]);
    expect(entries()).toEqual(["Question", "Book a room"]);
  });

  it("says when a status filter leaves nothing, although conversations exist", async () => {
    await render([thread("t2", "Question")], [REPORT]);
    await filter("Not finished");
    expect(entries()).toEqual([]);
    expect(container.textContent).toContain("No tasks match your filters.");
  });

  it("finds text inside a conversation", async () => {
    await render([thread("t2", "Question"), thread("t3", "Weather")], []);
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "about weather");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(entries()).toEqual(["Weather"]);
  });

  it("says when nothing is saved yet", async () => {
    await render([], []);
    expect(container.textContent).toContain("No saved tasks yet.");
  });
});
