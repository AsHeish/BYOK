export const AGENT_KEYS = [
  "Tab", "Shift+Tab", "PageUp", "PageDown", "Enter", "Escape",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
] as const;

export type AgentKey = (typeof AGENT_KEYS)[number];

export const AGENT_KEY_LIST = AGENT_KEYS.join(", ");

const KEY_ALIASES: Record<string, AgentKey> = {
  shifttab: "Shift+Tab",
  pgup: "PageUp",
  pgdn: "PageDown",
  return: "Enter",
  esc: "Escape",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
};

export const KEY_CODES: Record<Exclude<AgentKey, "Shift+Tab">, number> = {
  Tab: 9, Enter: 13, Escape: 27, PageUp: 33, PageDown: 34,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
};

export function normalizeAgentKey(value: unknown): AgentKey | undefined {
  const key = String(value || "").toLowerCase().replace(/\s+/g, "");
  return AGENT_KEYS.find((entry) => entry.toLowerCase() === key) ||
    (Object.hasOwn(KEY_ALIASES, key) ? KEY_ALIASES[key] : undefined);
}
