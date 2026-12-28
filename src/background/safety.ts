import type {
  AgentAction,
  AgentModelResponse,
  DomElementInfo,
  PageObservation,
  SafetyDecision
} from "../shared/types";
import { getActionElementIds, getActionFrameId } from "../shared/frames";
import { createId } from "../shared/ids";

export function isSafeNavigationUrl(value: string, base?: string): boolean {
  try {
    const url = new URL(value, base);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch { return false; }
}

export function isSafeControl(element: DomElementInfo): boolean {
  return !element.isDisabled;
}

export function guardObservedAction(action: AgentAction, observation: PageObservation): AgentAction | undefined {
  const frameId = getActionFrameId(action);
  if (frameId === undefined) return undefined;
  const page = frameId === 0 ? observation : observation.frameGuards?.[frameId];
  if (!page?.documentId) return undefined;
  const ids = getActionElementIds(action);
  const targets: Record<string, string> = {};
  for (const id of ids) {
    const element = observation.elements.find((entry) => entry.id === id);
    if (!element?.fingerprint || !isSafeControl(element)) return undefined;
    targets[id] = element.fingerprint;
  }
  return { ...action, guard: { id: createId("action"), documentId: page.documentId, formState: page.formState, url: page.url, targets } };
}

export function validateAgentAction(args: {
  modelResponse: AgentModelResponse;
  task: string;
  observation: PageObservation;
  userConfirmed?: boolean;
  screenshotShown?: boolean;
}): SafetyDecision {
  const actions = args.modelResponse.actions || (args.modelResponse.action ? [args.modelResponse.action] : []);
  for (const action of actions) {
    const targets = getActionElementIds(action);
    const unavailable = targets.find((id) => {
      const element = args.observation.elements.find((entry) => entry.id === id);
      return !element || element.isDisabled;
    });
    if (unavailable) {
      return { allowed: false, recoverable: true, riskLevel: args.modelResponse.risk_level,
        reason: `Target ${unavailable} is not currently observed or is disabled. No action was executed. Re-observe and scroll to the required field; do not guess an earlier element ID.` };
    }
    if (action.type === "click_at" && ![action.x, action.y].every((value) => value !== undefined && value >= 0 && value <= 1000)) {
      return { allowed: false, recoverable: true, riskLevel: args.modelResponse.risk_level,
        reason: "click_at requires x and y between 0 and 1000, measured on the latest screenshot. No action was executed." };
    }
    if (action.type === "click_at" && !args.screenshotShown) {
      return { allowed: false, recoverable: true, riskLevel: args.modelResponse.risk_level,
        reason: "click_at needs a current screenshot. No action was executed; use inspect_screenshot first, then choose the position from it." };
    }
    if (getActionFrameId(action) === undefined) {
      return { allowed: false, recoverable: true, riskLevel: args.modelResponse.risk_level,
        reason: "One action cannot combine elements from different embedded frames. No action was executed; use a separate action for each frame." };
    }
    if (["navigate", "open_tab"].includes(action.type) && (!action.url || !isSafeNavigationUrl(action.url, args.observation.url))) {
      return { allowed: false, recoverable: true, riskLevel: args.modelResponse.risk_level,
        reason: "Navigation requires a valid http(s) URL. No action was executed; choose a current page link or correct the URL." };
    }
    if (action.type === "run_parallel") {
      if (actions.length !== 1) {
        return {
          allowed: false,
          recoverable: true,
          riskLevel: args.modelResponse.risk_level,
          reason: "run_parallel must be the only action in its response. Return run_parallel by itself.",
        };
      }
      if (!action.parallelTasks?.length) {
        return {
          allowed: false,
          recoverable: true,
          riskLevel: args.modelResponse.risk_level,
          reason: "run_parallel requires at least one item in parallelTasks with url and goal.",
        };
      }
      const invalidTask = action.parallelTasks.find(
        (item) => !item.url || !item.goal?.trim() || !isSafeNavigationUrl(item.url, args.observation.url),
      );
      if (invalidTask) {
        return {
          allowed: false,
          recoverable: true,
          riskLevel: args.modelResponse.risk_level,
          reason: "Every run_parallel task requires a valid http(s) url and a non-empty goal.",
        };
      }
    }
  }
  return {
    allowed: true,
    riskLevel: args.modelResponse.risk_level,
    reason: "Action allowed."
  };
}
