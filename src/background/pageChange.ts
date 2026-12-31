import type { DomElementInfo, PageObservation } from "../shared/types";

const MAX_NAMES = 8;
const MAX_NAME_CHARS = 60;

// Tells the planner what its last actions did, such as opening or closing a section.
export function describePageChange(
  before: PageObservation,
  after: PageObservation,
): string {
  if (before.documentId !== after.documentId) {
    return "Page change after your last actions: a new page loaded.";
  }
  const oldElements = new Map(before.elements.map((entry) => [entry.id, entry]));
  const newIds = new Set(after.elements.map((entry) => entry.id));
  const states: string[] = [];
  for (const element of after.elements) {
    const old = oldElements.get(element.id);
    const changes = old ? describeStateChange(old, element) : "";
    if (changes) states.push(`${getName(element) || element.id} ${changes}`);
  }
  const parts = [
    after.url !== before.url ? "the address changed" : "",
    states.length ? `changed: ${list(states)}` : "",
  ];
  // A long page lists only the controls near the viewport, so the lists do not compare.
  if (listsAllControls(before) && listsAllControls(after)) {
    const added = after.elements.filter((entry) => !oldElements.has(entry.id));
    const removed = before.elements.filter((entry) => !newIds.has(entry.id));
    parts.push(
      added.length ? `new controls: ${listNames(added)}` : "",
      removed.length ? `controls that are gone: ${listNames(removed)}` : "",
    );
  }
  const changes = parts.filter(Boolean);
  if (!changes.length) {
    changes.push(
      before.text === after.text
        ? "none. The page looks the same as before them"
        : "only the page text changed",
    );
  }
  return `Page change after your last actions: ${changes.join("; ")}.`;
}

function describeStateChange(old: DomElementInfo, now: DomElementInfo): string {
  const oldName = getName(old);
  return [
    oldName && getName(now) !== oldName ? `(was ${oldName})` : "",
    now.isExpanded !== old.isExpanded && now.isExpanded !== undefined
      ? now.isExpanded
        ? "is now expanded"
        : "is now collapsed"
      : "",
    now.isSelected && !old.isSelected ? "is now selected" : "",
    now.checkedState && now.checkedState !== old.checkedState
      ? `is now ${now.checkedState}`
      : "",
    now.isDisabled !== old.isDisabled
      ? `is now ${now.isDisabled ? "disabled" : "enabled"}`
      : "",
  ]
    .filter(Boolean)
    .join(" and ");
}

function listsAllControls(page: PageObservation): boolean {
  return (
    (page.interactiveElementCount ?? page.elements.length) <=
    page.elements.length
  );
}

function getName(element: DomElementInfo): string {
  const name = element.label || element.text || element.placeholder;
  return name ? JSON.stringify(name.slice(0, MAX_NAME_CHARS)) : "";
}

function listNames(elements: DomElementInfo[]): string {
  const names = [...new Set(elements.map(getName).filter(Boolean))];
  return names.length ? list(names) : `${elements.length} without a name`;
}

function list(entries: string[]): string {
  const hidden = entries.length - MAX_NAMES;
  return `${entries.slice(0, MAX_NAMES).join(", ")}${hidden > 0 ? ` and ${hidden} more` : ""}`;
}
