// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../shared/defaults";
import type { AgentChatMessage, AgentSettings, ChatThread, RunReport } from "../shared/types";
import { App } from "./App";

vi.mock("./modelTransport", () => ({ connectModelTransport: () => () => undefined }));

type Listener = (message: unknown, sender: unknown, respond: (value: unknown) => void) => unknown;

const CONNECTED: AgentSettings = { ...DEFAULT_SETTINGS, apiKey: "key", model: "model-a" };
let container: HTMLDivElement;
let root: Root;
let stored: Record<string, unknown>;
let state: Record<string, unknown>;
let messageListeners: Listener[];
let storageListeners: Array<(changes: Record<string, unknown>, area: string) => void>;
let sent: Array<Record<string, unknown>>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  Element.prototype.scrollTo = vi.fn() as never;
  stored = { byokAgentSettings: CONNECTED };
  state = { running: false, logs: [] };
  messageListeners = [];
  storageListeners = [];
  sent = [];
  const event = (listeners: unknown[]) => ({
    addListener: (listener: unknown) => listeners.push(listener),
    removeListener: (listener: unknown) => listeners.splice(listeners.indexOf(listener), 1),
  });
  vi.stubGlobal("chrome", {
    runtime: {
      onMessage: event(messageListeners),
      sendMessage: (message: Record<string, unknown>, reply: (value: unknown) => void) => {
        sent.push(message);
        reply(message.type === "SIDEPANEL_GET_STATE" ? state : { ok: true, latencyMs: 12 });
      },
    },
    storage: {
      onChanged: event(storageListeners),
      local: {
        get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
        set: vi.fn(async (values: Record<string, unknown>) => {
          Object.assign(stored, values);
          const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { newValue }]));
          storageListeners.slice().forEach((listener) => listener(changes, "local"));
        }),
      },
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function open() {
  await act(async () => root.render(<App />));
}

function buttons(name: string): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll("button")).filter((element) =>
    !element.closest("[hidden]") &&
    (element.textContent?.trim() === name || element.getAttribute("aria-label") === name));
}

async function press(name: string) {
  expect(buttons(name)).toHaveLength(1);
  await act(async () => buttons(name)[0].click());
}

function chat(): HTMLElement {
  return container.querySelector<HTMLElement>(".chat-view")!;
}

function savedSettings() {
  return stored.byokAgentSettings as AgentSettings;
}

// Sends the message that a page posts before the agent submits a form.
async function requestReview(sender: unknown = { tab: { id: 1 } }) {
  const respond = vi.fn();
  await act(async () => {
    messageListeners.slice().forEach((listener) => listener(
      { type: "FORM_REVIEW", origin: "https://shop.test", label: "Send", fields: ["City: London"] },
      sender,
      respond,
    ));
  });
  return respond;
}

describe("first run", () => {
  it("opens the model setup and shows the chat once the connection works", async () => {
    stored = { byokAgentSettings: { ...CONNECTED, apiKey: "" } };
    await open();
    expect(container.textContent).toContain("Connect your AI model");
    expect(chat().hidden).toBe(true);
    expect(buttons("Chat")).toHaveLength(0);

    const key = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(key, "new-key");
      key.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTime(700));
    expect(savedSettings().apiKey).toBe("");

    await press("Test and connect");
    expect(sent.some(({ type }) => type === "SIDEPANEL_TEST_MODEL_CONNECTION")).toBe(true);
    expect(savedSettings().apiKey).toBe("new-key");
    expect(chat().hidden).toBe(false);
  });

  it("goes straight to the chat when a model is connected", async () => {
    await open();
    expect(chat().hidden).toBe(false);
    expect(container.textContent).not.toContain("Connect your AI model");
  });
});

describe("settings", () => {
  it("saves a change by itself after a short pause", async () => {
    await open();
    await press("Settings");
    await press("Quick");
    expect(savedSettings().maxSteps).toBe(CONNECTED.maxSteps);
    await act(async () => vi.advanceTimersByTime(700));
    expect(savedSettings()).toMatchObject({
      maxSteps: 40, maxActionsPerResponse: 10, observationTokenLimit: 2500, disableThinking: true,
    });
  });

  it("shows whether a change is saved", async () => {
    await open();
    await press("Settings");
    const status = () => container.querySelector(".save-status")!.textContent;
    expect(status()).toBe("");
    await press("Quick");
    expect(status()).toBe("Saving…");
    await act(async () => vi.advanceTimersByTime(700));
    expect(status()).toBe("Saved");
    const key = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(key, "");
      key.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(status()).toContain("Not saved yet");
  });

  it("shows edited suggestions in the chat that stayed open behind it", async () => {
    await open();
    await press("Settings");
    expect(chat().hidden).toBe(true);
    await act(async () => chrome.storage.local.set({ byokAgentChatSuggestions: ["My own idea"] }));
    await press("Chat");
    expect(chat().textContent).toContain("My own idea");
  });
});

describe("form review", () => {
  beforeEach(() => {
    state = { running: true, logs: [] };
  });

  it("shows the form and sends it only after approval", async () => {
    await open();
    const respond = await requestReview();
    const review = container.querySelector(".review")!;
    expect(review.textContent).toContain("shop.test");
    expect([review.querySelector("dt")!.textContent, review.querySelector("dd")!.textContent]).toEqual(["City", "London"]);
    expect(respond).not.toHaveBeenCalled();
    await press("Send");
    expect(respond).toHaveBeenCalledExactlyOnceWith(true);
    expect(container.querySelector(".review")).toBeNull();
    expect(sent.some(({ type }) => type === "SIDEPANEL_STOP_TASK")).toBe(false);
  });

  it("refuses the form and stops the task when it should not be sent", async () => {
    await open();
    const respond = await requestReview();
    await press("Don't send, stop");
    expect(respond).toHaveBeenCalledExactlyOnceWith(false);
    expect(sent.some(({ type }) => type === "SIDEPANEL_STOP_TASK")).toBe(true);
  });

  it("refuses a waiting form when the task ends", async () => {
    await open();
    const respond = await requestReview();
    await act(async () => messageListeners.slice().forEach((listener) =>
      listener({ type: "AGENT_STATUS", running: false }, {}, vi.fn())));
    expect(respond).toHaveBeenCalledExactlyOnceWith(false);
    expect(container.querySelector(".review")).toBeNull();
  });

  it("ignores requests that do not come from a page", async () => {
    await open();
    await requestReview({});
    expect(container.querySelector(".review")).toBeNull();
  });
});

describe("chat results", () => {
  const message = (overrides: Partial<AgentChatMessage>): AgentChatMessage => ({
    id: "m1", role: "user", content: "Book a room", kind: "message", timestamp: 1, runId: "run-1", ...overrides,
  });
  const report = (overrides: Partial<RunReport>) => ({
    id: "run-1", task: "Book a room", status: "failed", startUrl: "https://hotel.test/", requirements: [],
    evidence: [], findings: [], usage: { totalTokens: 5 }, startedAt: 1, updatedAt: 2, endedAt: 2, ...overrides,
  });

  it("continues a failed task from its checkpoint", async () => {
    state.chatMessages = [message({}), message({ id: "m2", role: "assistant", kind: "error", content: "Invalid key" })];
    await open();
    await press("Continue from this page");
    expect(sent.at(-1)).toMatchObject({
      type: "SIDEPANEL_SEND_CHAT", message: "Book a room", options: { retryRunId: "run-1" },
    });
  });

  it("sends a suggested answer with one click", async () => {
    state.chatMessages = [message({
      id: "m2", role: "assistant", kind: "question", content: "Which office?", suggestions: ["Main office", "Warehouse"],
    })];
    await open();
    await press("Warehouse");
    expect(sent.at(-1)).toMatchObject({ type: "SIDEPANEL_SEND_CHAT", message: "Warehouse" });
  });

  it("offers Settings only for problems that Settings can fix", async () => {
    state.chatMessages = [message({ role: "assistant", kind: "error", content: "The page could not be read." })];
    await open();
    expect(buttons("Open Settings")).toHaveLength(0);
    const problem = message({ id: "m2", role: "assistant", kind: "error", content: "The model provider rejected the API key" });
    await act(async () => messageListeners.slice().forEach((listener) =>
      listener({ type: "AGENT_CHAT_MESSAGE", message: problem }, {}, vi.fn())));
    await press("Open Settings");
    expect(chat().hidden).toBe(true);
  });

  it("lists the steps of the running task only, in plain words", async () => {
    state = {
      running: true, waitingForModel: true, chatMessages: [message({})],
      logs: [
        { id: "l1", runId: "run-0", level: "info", message: "Open old.test", timestamp: 1 },
        { id: "l2", level: "info", message: "Observed tab-1: Hotel", timestamp: 2 },
        ...Array.from({ length: 7 }, (_, index) => (
          { id: `s${index}`, runId: "run-1", level: "info", message: `Step ${index + 1}`, timestamp: 3 }
        )),
      ],
    };
    await open();
    const steps = () => Array.from(chat().querySelectorAll(".step-list li")).map(({ textContent }) => textContent);
    expect(steps()).toEqual(["Step 3", "Step 4", "Step 5", "Step 6", "Step 7"]);
    expect(chat().querySelector(".step-now")!.textContent).toBe("Deciding what to do next…");
    await press("Show 2 earlier steps");
    expect(steps()).toHaveLength(7);
  });

  it("does not replace a running task when Enter is pressed", async () => {
    state = { running: true, logs: [], chatMessages: [message({})] };
    stored.byokAgentTaskDraft = "Next request";
    await open();
    const input = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Next request");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(sent.some(({ type }) => type === "SIDEPANEL_SEND_CHAT")).toBe(false);
    expect(input.value).toBe("Next request");
  });

  it("clears the chat only after a second click", async () => {
    state.chatMessages = [message({})];
    await open();
    await press("Clear chat");
    expect(sent.some(({ type }) => type === "SIDEPANEL_CLEAR_CHAT")).toBe(false);
    await press("Click again to clear");
    expect(sent.some(({ type }) => type === "SIDEPANEL_CLEAR_CHAT")).toBe(true);
  });

  it("forgets the first click after a few seconds", async () => {
    state.chatMessages = [message({})];
    await open();
    await press("Clear chat");
    await act(async () => vi.advanceTimersByTime(5000));
    expect(buttons("Click again to clear")).toHaveLength(0);
    await press("Clear chat");
    expect(sent.some(({ type }) => type === "SIDEPANEL_CLEAR_CHAT")).toBe(false);
  });

  it("says so when a task was stopped", async () => {
    state.chatMessages = [message({})];
    stored.byokAgentRunReports = [report({ status: "stopped" })];
    await open();
    expect(container.querySelector(".task-stopped")?.textContent).toContain("Stopped");
  });

  it("shows the steps of a finished task from its saved report", async () => {
    state.chatMessages = [message({}), message({ id: "m2", role: "assistant", kind: "answer", content: "Booked" })];
    stored.byokAgentRunReports = [report({ status: "completed", evidence: [
      { id: "e1", kind: "observation", summary: "Observed Hotel", createdAt: 1 },
      { id: "e2", kind: "action", summary: "click el-4: Clicked", step: 'Click "Book"', createdAt: 2 },
    ] as RunReport["evidence"] })];
    await open();
    const summary = container.querySelector(".task-summary")!;
    expect(summary.querySelector("summary")!.textContent).toContain("Finished · 1s · 1 step");
    expect(Array.from(summary.querySelectorAll("li")).map(({ textContent }) => textContent)).toEqual(['Click "Book"']);
  });

  it("opens the conversation of a past task", async () => {
    state.threads = [{ id: "t1", title: "Hotel", createdAt: 1, updatedAt: 2, messages: [message({})] }] as ChatThread[];
    stored.byokAgentRunReports = [report({})];
    await open();
    await press("Past tasks");
    expect(chat().hidden).toBe(true);
    await press("Book a room");
    expect(sent.at(-1)).toMatchObject({ type: "SIDEPANEL_SELECT_THREAD", threadId: "t1" });
    expect(chat().hidden).toBe(false);
  });
});
