import type { AgentAction, DomElementInfo } from "./types";

type StepTarget = Pick<
  DomElementInfo,
  "label" | "text" | "placeholder" | "name"
>;

const MAX_NAME_CHARS = 90;

// Describes an action the way a person would, without element IDs or typed values.
// Returns undefined for actions that are not a step of their own, such as the final answer.
export function describeStep(
  action: AgentAction,
  target?: StepTarget,
): string | undefined {
  const name = (
    target?.label ||
    target?.text ||
    target?.placeholder ||
    target?.name ||
    ""
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS);
  const named = (withName: string, without: string) =>
    name ? `${withName} "${name}"` : without;

  switch (action.type) {
    case "click":
      return named("Click", "Click on the page");
    case "click_at":
      return "Click on the page";
    case "hover":
      return named("Point at", "Point at the page");
    case "multi_click":
      return `Click ${countOf(action.elementIds?.length, "item")}`;
    case "fill":
      return named("Fill in", "Fill in a field");
    case "type":
      return named("Type in", "Type in a field");
    case "select":
      return named("Choose an option in", "Choose an option");
    case "drag":
      return named("Drag", "Drag an item");
    case "multi_drag":
      return `Drag ${countOf(action.dragPairs?.length, "item")}`;
    case "upload_file":
      return named("Upload a file to", "Upload a file");
    case "press_key":
      return action.key === "PageUp" || action.key === "PageDown"
        ? `Scroll ${action.key === "PageUp" ? "up" : "down"}`
        : `Press ${action.key || "a key"}`;
    case "scroll":
      return `Scroll ${action.direction || "down"}`;
    case "navigate":
    case "open_tab":
      return `Open ${describeUrl(action.url)}`;
    case "summarize_pdf":
      return "Read the PDF";
    case "read_page":
    case "extract":
    case "summarize_page":
      return "Read the page";
    case "inspect_screenshot":
      return "Look at the page";
    case "find_in_page":
      return "Search the page";
    case "wait_for":
      return "Wait for the page";
    case "list_downloads":
      return "Check the downloads";
    case "ask_user":
    case "done":
      return undefined;
    case "run_parallel":
      return "Work on several pages at once";
    default:
      return sentenceCase(action.type);
  }
}

function countOf(count: number | undefined, noun: string): string {
  return count === 1 ? `1 ${noun}` : `${count || "several"} ${noun}s`;
}

function describeUrl(url: string | undefined): string {
  try {
    return new URL(url || "").hostname.replace(/^www\./, "");
  } catch {
    return "a page";
  }
}

function sentenceCase(type: string): string {
  const text = type.replaceAll("_", " ");
  return text[0].toUpperCase() + text.slice(1);
}
