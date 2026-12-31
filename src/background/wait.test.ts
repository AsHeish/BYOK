import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAction } from "../shared/types";
import {
  advanceDomStability,
  NAVIGATION_SETTLEMENT_OPTIONS,
  needsAutomaticDomSettlement,
  waitForDomSettlement,
  type DomSettlementSample,
} from "./wait";

describe("DOM stability", () => {
  it("requires three consecutive complete samples and resets when the DOM changes", () => {
    const first = advanceDomStability(undefined, 0, "state-a", "complete", 3);
    expect(first.matched).toBe(false);

    const second = advanceDomStability(first.signature, first.stableSamples, "state-a", "complete", 3);
    expect(second.matched).toBe(false);

    const changed = advanceDomStability(second.signature, second.stableSamples, "state-b", "complete", 3);
    expect(changed.matched).toBe(false);
    expect(changed.stableSamples).toBe(1);

    const changedSecond = advanceDomStability(changed.signature, changed.stableSamples, "state-b", "complete", 3);
    expect(changedSecond.matched).toBe(false);
    const changedThird = advanceDomStability(changedSecond.signature, changedSecond.stableSamples, "state-b", "complete", 3);
    expect(changedThird.matched).toBe(true);
  });

  it("waits through the minimum observation window before reporting stability", async () => {
    const events: string[] = [];
    const result = await waitForDomSettlement(
      async () => {
        events.push("sample");
        return { signature: "stable", readyState: "complete" };
      },
      async () => {
        events.push("pause");
      },
      () => false,
      { minimumSamples: 4, requiredStableSamples: 3, maximumSamples: 8 },
    );
    events.push("next-llm-call");

    expect(result).toEqual({ settled: true, cancelled: false, sampleCount: 4 });
    expect(events).toEqual([
      "pause", "sample",
      "pause", "sample",
      "pause", "sample",
      "pause", "sample",
      "next-llm-call",
    ]);
  });

  it("resets stability when a delayed browser update changes the DOM", async () => {
    const signatures = ["before", "before", "after", "after", "after"];
    const result = await waitForDomSettlement(
      async () => ({ signature: signatures.shift() || "after", readyState: "complete" }),
      async () => undefined,
      () => false,
      { minimumSamples: 3, requiredStableSamples: 3, maximumSamples: 8 },
    );

    expect(result).toEqual({ settled: true, cancelled: false, sampleCount: 5 });
    expect(signatures).toEqual([]);
  });

  it("returns a bounded timeout when the DOM keeps changing", async () => {
    let sample = 0;
    const result = await waitForDomSettlement(
      async () => ({ signature: `state-${sample += 1}`, readyState: "complete" }),
      async () => undefined,
      () => false,
      { minimumSamples: 3, requiredStableSamples: 3, maximumSamples: 5 },
    );

    expect(result).toEqual({ settled: false, cancelled: false, sampleCount: 5 });
    expect(sample).toBe(5);
  });

  it("keeps its time limit when each check of the page is slow", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const result = await waitForDomSettlement(
      async () => {
        now += 1_000;
        return { signature: "stable", readyState: "complete" };
      },
      async () => undefined,
      () => false,
    );
    expect(result).toEqual({ settled: false, cancelled: false, sampleCount: 3 });
    vi.restoreAllMocks();
  });

  it("stops sampling when the task is cancelled", async () => {
    let cancelled = false;
    let samples = 0;
    const result = await waitForDomSettlement(
      async () => {
        samples += 1;
        return { signature: "stable", readyState: "complete" };
      },
      async () => {
        cancelled = true;
      },
      () => cancelled,
    );

    expect(result).toEqual({ settled: false, cancelled: true, sampleCount: 0 });
    expect(samples).toBe(0);
  });
});

describe("evidence-based settlement", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Replays the samples and then repeats the last one.
  function settle(
    samples: Array<Partial<DomSettlementSample>>,
    options?: Parameters<typeof waitForDomSettlement>[3],
  ) {
    let index = 0;
    return waitForDomSettlement(
      async () => ({
        signature: "page",
        readyState: "complete",
        ...samples[Math.min(index++, samples.length - 1)],
      }),
      async () => undefined,
      () => false,
      options,
    );
  }

  it("waits a full second when nothing shows that the page is ready", async () => {
    expect(await settle([{}])).toEqual({
      settled: true,
      cancelled: false,
      sampleCount: 10,
    });
  });

  it("needs 500ms without changes when nothing shows that the page is ready", async () => {
    const changes = Array.from({ length: 8 }, (_, index) => ({
      signature: `state-${index}`,
    }));
    expect((await settle([...changes, {}])).sampleCount).toBe(14);
  });

  it.each([
    ["responded", 4],
    ["new-view", 6],
  ] as const)(
    "ends early after %s evidence and %i quiet samples",
    async (evidence, sampleCount) => {
      expect(await settle([{ evidence }])).toEqual({
        settled: true,
        cancelled: false,
        sampleCount,
      });
    },
  );

  it.each<[string, Partial<DomSettlementSample>, number]>([
    ["the page changes", { signature: "changed" }, 8],
    ["a request finishes", { completedRequests: 1 }, 8],
    ["a loading sign appears", { evidence: undefined }, 8],
    ["the document starts loading", { readyState: "loading" }, 8],
  ])("starts over when %s", async (_name, interruption, sampleCount) => {
    const ready = {
      evidence: "responded",
      completedRequests: 0,
    } satisfies Partial<DomSettlementSample>;
    const result = await settle([
      ready,
      ready,
      ready,
      { ...ready, ...interruption },
      ready,
    ]);
    expect(result).toEqual({ settled: true, cancelled: false, sampleCount });
  });

  it("limits the wait after a navigation to 1.5 seconds", async () => {
    let sample = 0;
    const result = await waitForDomSettlement(
      async () => ({ signature: `state-${sample += 1}`, readyState: "complete" }),
      async () => undefined,
      () => false,
      NAVIGATION_SETTLEMENT_OPTIONS,
    );
    expect(result).toEqual({ settled: false, cancelled: false, sampleCount: 15 });
  });

  it("keeps its schedule when each page check is slow", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await waitForDomSettlement(
      async () => {
        now += 40;
        return { signature: "page", readyState: "complete" };
      },
      async (milliseconds) => {
        now += milliseconds;
      },
      () => false,
    );
    expect(now).toBe(1_040);
  });
});

describe("automatic settlement action selection", () => {
  it.each<AgentAction>([
    { type: "click", elementId: "el-1" },
    { type: "fill", elementId: "el-1", text: "value" },
    { type: "select", elementId: "el-1", text: "option" },
    { type: "upload_file", elementId: "el-1" },
    { type: "scroll", direction: "down" },
  ])("waits after $type interactions", (action) => {
    expect(needsAutomaticDomSettlement([action])).toBe(true);
  });

  it.each<AgentAction>([
    { type: "extract" },
    { type: "read_page" },
    { type: "wait_for", waitCondition: "dom_stable" },
    { type: "navigate", url: "https://example.com" },
    { type: "done", outcome: "completed" },
  ])("does not add a second settlement barrier after $type", (action) => {
    expect(needsAutomaticDomSettlement([action])).toBe(false);
  });
});
