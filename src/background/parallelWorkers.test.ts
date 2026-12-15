import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../shared/defaults";
import type {
  AgentModelResponse,
  PageObservation,
  ParallelWorkerStatus,
} from "../shared/types";
import {
  startParallelWorkerBatch,
  type ParallelWorkersHost,
} from "./parallelWorkers";
import { validateAgentAction } from "./safety";

function makeObservation(url: string, title: string): PageObservation {
  return {
    documentId: `doc-${title}`,
    url,
    title,
    text: `Content for ${title}`,
    elements: [],
  };
}

function makeHost(
  overrides: Partial<ParallelWorkersHost> = {},
): ParallelWorkersHost {
  let nextTabId = 100;
  let nextAlias = 2;
  const openTabs = new Set<number>();

  return {
    parentTask: "Compare pages",
    settings: { ...DEFAULT_SETTINGS, maxParallelTabs: 2 },
    parentSignal: new AbortController().signal,
    openWorkerTab: async () => {
      const tabId = nextTabId++;
      const tabAlias = `tab-${nextAlias++}`;
      openTabs.add(tabId);
      return { ok: true, tab: { tabId, tabAlias } };
    },
    closeWorkerTab: async (tabId) => {
      openTabs.delete(tabId);
    },
    isWorkerTabOwned: async (tabId) => openTabs.has(tabId),
    observeTab: async (tabId) =>
      makeObservation(`https://example.com/${tabId}`, `Page ${tabId}`),
    readTabDocument: async (tabId) => ({
      url: `https://example.com/${tabId}`,
      title: `Page ${tabId}`,
      markdown: `Markdown ${tabId}`,
      sourceCharacters: 12,
      truncated: false,
    }),
    executeTabAction: async () => ({ ok: true, message: "ok" }),
    requestModel: async (): Promise<AgentModelResponse> => ({
      mode: "browser",
      thought_summary: "Finished page",
      risk_level: "low",
      action: { type: "done", outcome: "completed", text: "Summary result" },
    }),
    recordFinding: vi.fn(),
    recordActionEvidence: vi.fn(),
    recordObservationEvidence: vi.fn(),
    onLog: vi.fn(),
    onWorkersChange: vi.fn(),
    sleep: async () => undefined,
    ...overrides,
  };
}

describe("parallelWorkers", () => {
  it("enforces maxParallelTabs concurrency cap and closes worker tabs on completion", async () => {
    let active = 0;
    let peakActive = 0;
    const closedTabs: number[] = [];
    const findings: string[] = [];

    const host = makeHost({
      settings: { ...DEFAULT_SETTINGS, maxParallelTabs: 2 },
      requestModel: async () => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return {
          mode: "browser",
          thought_summary: "Done",
          risk_level: "low",
          action: { type: "done", outcome: "completed", text: "Collected data" },
        };
      },
      closeWorkerTab: async (tabId) => {
        closedTabs.push(tabId);
      },
      recordFinding: ({ tabAlias }) => {
        findings.push(tabAlias);
      },
    });

    const batch = startParallelWorkerBatch(
      [
        { url: "https://a.example.com", goal: "Read A", label: "Site A" },
        { url: "https://b.example.com", goal: "Read B", label: "Site B" },
        { url: "https://c.example.com", goal: "Read C", label: "Site C" },
        { url: "https://d.example.com", goal: "Read D", label: "Site D" },
      ],
      host,
    );

    const outcomes = await batch.promise;
    expect(peakActive).toBe(2);
    expect(outcomes).toHaveLength(4);
    expect(outcomes.every((item) => item.status === "completed")).toBe(true);
    expect(findings).toHaveLength(4);
    expect(closedTabs).toHaveLength(4);
  });

  it("isolates stopping a single worker without stopping sibling workers", async () => {
    let latestStatuses: ParallelWorkerStatus[] = [];
    let releaseFirst: (() => void) | undefined;
    let callCount = 0;

    const host = makeHost({
      settings: { ...DEFAULT_SETTINGS, maxParallelTabs: 2 },
      onWorkersChange: (workers) => {
        latestStatuses = workers;
      },
      requestModel: async (_messages, signal) => {
        const current = ++callCount;
        if (current === 1) {
          await new Promise<void>((resolve, reject) => {
            releaseFirst = resolve;
            signal.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          });
        }
        return {
          mode: "browser",
          thought_summary: "Done",
          risk_level: "low",
          action: { type: "done", outcome: "completed", text: "Worker 2 done" },
        };
      },
    });

    const batch = startParallelWorkerBatch(
      [
        { url: "https://slow.example.com", goal: "Slow", label: "Slow" },
        { url: "https://fast.example.com", goal: "Fast", label: "Fast" },
      ],
      host,
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    const slowWorker = latestStatuses.find((entry) => entry.label === "Slow");
    expect(slowWorker).toBeDefined();
    expect(batch.stopWorker(slowWorker!.id)).toBe(true);
    releaseFirst?.();

    const outcomes = await batch.promise;
    expect(outcomes[0].status).toBe("stopped");
    expect(outcomes[1].status).toBe("completed");
  });

  it("stops a worker immediately if its tab leaves the AI Agent tab group", async () => {
    const ownedTabs = new Set<number>([200]);
    const host = makeHost({
      openWorkerTab: async () => ({
        ok: true,
        tab: { tabId: 200, tabAlias: "tab-2" },
      }),
      isWorkerTabOwned: async (tabId) => ownedTabs.has(tabId),
      observeTab: async () => {
        ownedTabs.delete(200);
        return makeObservation("https://example.com", "Example");
      },
      requestModel: async () => ({
        mode: "browser",
        thought_summary: "Scroll",
        risk_level: "low",
        action: { type: "scroll", direction: "down" },
      }),
    });

    const batch = startParallelWorkerBatch(
      [{ url: "https://example.com", goal: "Check page", label: "Example" }],
      host,
    );
    const outcomes = await batch.promise;
    expect(outcomes[0].status).toBe("stopped");
    expect(outcomes[0].summary).toContain("AI Agent tab group");
  });

  it("rejects unsafe or batched run_parallel actions in safety validation", () => {
    const observation = makeObservation("https://example.com", "Home");
    const batched = validateAgentAction({
      task: "Compare",
      observation,
      modelResponse: {
        mode: "browser",
        thought_summary: "Run",
        risk_level: "low",
        actions: [
          {
            type: "run_parallel",
            parallelTasks: [{ url: "https://a.example.com", goal: "Read A" }],
          },
          { type: "scroll", direction: "down" },
        ],
      },
    });
    expect(batched.allowed).toBe(false);

    const badUrl = validateAgentAction({
      task: "Compare",
      observation,
      modelResponse: {
        mode: "browser",
        thought_summary: "Run",
        risk_level: "low",
        actions: [
          {
            type: "run_parallel",
            parallelTasks: [{ url: "chrome://settings", goal: "Read settings" }],
          },
        ],
      },
    });
    expect(badUrl.allowed).toBe(false);
  });
});
