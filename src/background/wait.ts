import type { AgentAction, SettlementEvidence } from "../shared/types";

export interface DomStabilityProgress {
  signature?: string;
  stableSamples: number;
  matched: boolean;
}

export interface DomSettlementSample {
  signature: string;
  readyState: DocumentReadyState;
  evidence?: SettlementEvidence;
  completedRequests?: number;
}

export interface DomSettlementResult {
  settled: boolean;
  cancelled: boolean;
  sampleCount: number;
}

interface DomSettlementOptions {
  sampleIntervalMs: number;
  requiredStableSamples: number;
  minimumSamples: number;
  maximumSamples: number;
}

// Without evidence that the page is ready: at least one second, the last 500ms of it
// unchanged, and never more than 3 seconds.
const DEFAULT_SETTLEMENT_OPTIONS: DomSettlementOptions = {
  sampleIntervalMs: 100,
  requiredStableSamples: 6,
  minimumSamples: 10,
  maximumSamples: 30,
};

// Navigations already waited for the tab to finish loading, so 1.5 seconds is the limit.
export const NAVIGATION_SETTLEMENT_OPTIONS: Partial<DomSettlementOptions> = {
  minimumSamples: 15,
  maximumSamples: 15,
};

// Consecutive quiet samples that end the wait early once there is evidence.
const EARLY_STABLE_SAMPLES: Record<SettlementEvidence, number> = {
  responded: 4,
  "new-view": 6,
};

const AUTO_SETTLE_ACTION_TYPES = new Set<AgentAction["type"]>([
  "click",
  "multi_click",
  "drag",
  "multi_drag",
  "upload_file",
  "fill",
  "type",
  "select",
  "press_key",
  "hover",
  "click_at",
  "scroll",
  "find_in_page",
]);

export function advanceDomStability(
  previousSignature: string | undefined,
  stableSamples: number,
  nextSignature: string,
  readyState: DocumentReadyState,
  requiredSamples: number,
): DomStabilityProgress {
  const nextSamples =
    readyState === "complete" && nextSignature === previousSignature
      ? stableSamples + 1
      : 1;
  return {
    signature: nextSignature,
    stableSamples: nextSamples,
    matched: readyState === "complete" && nextSamples >= requiredSamples,
  };
}

export function isPageTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.includes("page stopped responding");
}

export function needsAutomaticDomSettlement(actions: AgentAction[]): boolean {
  return actions.some((action) => AUTO_SETTLE_ACTION_TYPES.has(action.type));
}

export async function waitForDomSettlement(
  readSample: () => Promise<DomSettlementSample | undefined>,
  pause: (milliseconds: number) => Promise<void>,
  isCancelled: () => boolean,
  options: Partial<DomSettlementOptions> = {},
): Promise<DomSettlementResult> {
  const config = { ...DEFAULT_SETTLEMENT_OPTIONS, ...options };
  let previousSignature: string | undefined;
  let previousRequests: number | undefined;
  let stableSamples = 0;
  let readySamples = 0;
  const startedAt = Date.now();
  let sampleCount = 0;

  // The time limit also holds when each check of a heavy page is slow.
  const timeLimitMs = config.maximumSamples * config.sampleIntervalMs;
  while (
    sampleCount < config.maximumSamples &&
    Date.now() - startedAt < timeLimitMs
  ) {
    sampleCount += 1;
    if (isCancelled()) {
      return { settled: false, cancelled: true, sampleCount: sampleCount - 1 };
    }

    // Sampling on a fixed schedule keeps slow page checks from stretching the wait.
    const nextSampleAt = startedAt + sampleCount * config.sampleIntervalMs;
    await pause(
      Math.max(nextSampleAt - Date.now(), config.sampleIntervalMs / 2),
    );
    if (isCancelled()) {
      return { settled: false, cancelled: true, sampleCount: sampleCount - 1 };
    }

    const sample = await readSample();
    if (!sample) {
      previousSignature = undefined;
      stableSamples = 0;
      readySamples = 0;
      continue;
    }

    const progress = advanceDomStability(
      previousSignature,
      stableSamples,
      sample.signature,
      sample.readyState,
      config.requiredStableSamples,
    );
    const isQuiet =
      progress.stableSamples > 1 &&
      sample.completedRequests === previousRequests;
    previousSignature = progress.signature;
    previousRequests = sample.completedRequests;
    stableSamples = progress.stableSamples;
    if (!sample.evidence || sample.readyState !== "complete") {
      readySamples = 0;
    } else {
      readySamples = isQuiet ? readySamples + 1 : 1;
    }

    const isReadyEarly =
      sample.evidence !== undefined &&
      readySamples >= EARLY_STABLE_SAMPLES[sample.evidence];
    if (
      isReadyEarly ||
      (sampleCount >= config.minimumSamples && progress.matched)
    ) {
      return { settled: true, cancelled: false, sampleCount };
    }
  }

  return {
    settled: false,
    cancelled: false,
    sampleCount,
  };
}
