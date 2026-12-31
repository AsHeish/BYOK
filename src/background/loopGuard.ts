import type { AgentAction, PageObservation } from "../shared/types";
import { progressKey } from "./jevActions";

// Counts include the current proposal.
const WARN_AT_REPEATS = 3;
const STOP_AT_REPEATS = 5;
// Waiting on an unchanged page is expected, and these three have their own limits.
const UNCOUNTED = new Set<AgentAction["type"]>([
  "wait_for",
  "done",
  "ask_user",
]);

export type LoopVerdict = "ok" | "warn" | "stop";

// Leaves out the scroll position and focus, because scrolling between two clicks on the same
// control does not make the second one new.
function clickKey(page: PageObservation): unknown[] {
  return [
    page.url,
    page.title,
    page.text,
    page.viewport?.pageHeight,
    page.elements
      .map((element) =>
        JSON.stringify([
          element.id,
          element.label,
          element.text,
          element.value,
          element.checkedState,
          element.isExpanded,
          element.isSelected,
        ]),
      )
      .sort(),
  ];
}

// Spots the planner asking for the same actions on a page that looks the same as before.
export function createLoopGuard() {
  const seen = new Map<string, number>();
  return (
    observation: PageObservation,
    actions: AgentAction[],
    tabAlias: string,
  ): LoopVerdict => {
    const counted = actions.filter((action) => !UNCOUNTED.has(action.type));
    if (!counted.length) return "ok";
    const key = JSON.stringify([
      tabAlias,
      counted[0].type === "click"
        ? clickKey(observation)
        : progressKey(observation, counted[0]),
      counted.map((action) => [
        action.type,
        action.elementId,
        action.elementIds,
        action.targetElementId,
        action.dragPairs,
        action.text,
        action.matchNumber,
        action.key,
        action.replace,
        action.checked,
        action.x,
        action.y,
        action.direction,
        action.url,
        action.tabAlias,
      ]),
    ]);
    const repeats = (seen.get(key) || 0) + 1;
    seen.set(key, repeats);
    if (repeats >= STOP_AT_REPEATS) return "stop";
    return repeats >= WARN_AT_REPEATS ? "warn" : "ok";
  };
}
