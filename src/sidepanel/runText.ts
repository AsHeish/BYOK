import type { RunReport, RunStatus } from "../shared/types";

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  running: "Working",
  completed: "Finished",
  partial: "Partly finished",
  blocked: "Waiting for you",
  failed: "Failed",
  step_limit: "Step limit reached",
  stopped: "Stopped",
  interrupted: "Interrupted",
};

export function getRunSteps(report: RunReport): string[] {
  return report.evidence.flatMap(({ step }) => (step ? [step] : []));
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(1, Math.round(milliseconds / 1000));
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}
