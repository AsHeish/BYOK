import type { AgentAction } from "./types";

// Elements in cross-origin frames carry their browser frame ID, such as "f12-el-3".
const FRAME_ELEMENT_ID = /^f(\d+)-(.+)$/;

export function toFrameElementId(frameId: number, elementId: string): string {
  return `f${frameId}-${elementId}`;
}

export function parseElementId(id: string): { frameId: number; elementId: string } {
  const match = FRAME_ELEMENT_ID.exec(id);
  return match
    ? { frameId: Number(match[1]), elementId: match[2] }
    : { frameId: 0, elementId: id };
}

export function getActionElementIds(action: AgentAction): string[] {
  return [
    action.elementId,
    ...(action.elementIds || []),
    action.targetElementId,
    ...(action.dragPairs || []).flatMap((pair) => [pair.elementId, pair.targetElementId]),
  ].filter((id): id is string => Boolean(id));
}

// Undefined when the action spans several frames, which no single content script can do.
export function getActionFrameId(action: AgentAction): number | undefined {
  const frameIds = new Set(getActionElementIds(action).map((id) => parseElementId(id).frameId));
  if (frameIds.size > 1) return undefined;
  return [...frameIds][0] ?? 0;
}

// The content script inside a frame knows its elements by their local IDs.
export function toFrameLocalAction(action: AgentAction): AgentAction {
  const local = (id: string) => parseElementId(id).elementId;
  return {
    ...action,
    elementId: action.elementId && local(action.elementId),
    elementIds: action.elementIds?.map(local),
    targetElementId: action.targetElementId && local(action.targetElementId),
    dragPairs: action.dragPairs?.map((pair) => ({
      elementId: local(pair.elementId),
      targetElementId: local(pair.targetElementId),
    })),
    guard: action.guard && {
      ...action.guard,
      targets: Object.fromEntries(
        Object.entries(action.guard.targets).map(([id, fingerprint]) => [local(id), fingerprint]),
      ),
    },
  };
}
