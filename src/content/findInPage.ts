const CONTEXT_CHARS = 600;
const LINE_CHARS = 160;
const URL_PATTERN =
  /\b[a-z][\w+.-]{0,20}:\/\/|\bwww\.|\b[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}\//i;
const SKIPPED_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "TEXTAREA",
]);

interface Segment {
  start: number;
  element: Element;
}

export interface PageMatch {
  element: Element;
  number: number;
  total: number;
  outsideUrls: number;
  line: string;
  context: string;
}

function isInsideUrl(text: string, index: number): boolean {
  let start = index;
  let end = index;
  while (start > 0 && !/\s/.test(text[start - 1])) start -= 1;
  while (end < text.length && !/\s/.test(text[end])) end += 1;
  const url = URL_PATTERN.exec(text.slice(start, end));
  return Boolean(url && start + url.index <= index);
}

function getLine(text: string, start: number, end: number): string {
  const lineStart = text.lastIndexOf("\n", start) + 1;
  const nextBreak = text.indexOf("\n", end);
  const lineEnd = nextBreak < 0 ? text.length : nextBreak;
  const from =
    lineEnd - lineStart > LINE_CHARS
      ? Math.max(lineStart, start - LINE_CHARS / 2)
      : lineStart;
  return text.slice(from, Math.min(lineEnd, from + LINE_CHARS)).trim();
}

// Covers open shadow roots and same-origin frames. Frames from other sites have their own script.
// Matches inside web addresses come last, because a task rarely means those.
export function findInPage(
  query: string,
  matchNumber = 1,
): PageMatch | undefined {
  const words = query
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words[0]) return undefined;

  const segments: Segment[] = [];
  let text = "";
  let lastBlock: Element | undefined;

  const visit = (node: Node, parent: Element, block: Element) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const view = parent.ownerDocument.defaultView || window;
      if (view.getComputedStyle(parent).visibility === "hidden") return;
      let value = (node.textContent || "").replace(/\s+/g, " ");
      if (!value) return;
      if (lastBlock && lastBlock !== block && !text.endsWith("\n"))
        text = `${text.trimEnd()}\n`;
      if (/\s$/.test(text)) value = value.trimStart();
      if (!value) return;
      lastBlock = block;
      segments.push({ start: text.length, element: parent });
      text += value;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    if (SKIPPED_TAGS.has(element.tagName.toUpperCase())) return;
    const { display } = (
      element.ownerDocument.defaultView || window
    ).getComputedStyle(element);
    if (display === "none") return;
    const nextBlock =
      display.startsWith("inline") || display === "contents" ? block : element;
    if (element.tagName === "IFRAME") {
      const body = (element as HTMLIFrameElement).contentDocument?.body;
      if (body) visit(body, body, body);
      return;
    }
    for (const child of element.shadowRoot?.childNodes || [])
      visit(child, element, nextBlock);
    for (const child of element.childNodes) visit(child, element, nextBlock);
  };
  visit(document.body, document.body, document.body);

  const found = Array.from(
    text.matchAll(new RegExp(words.join("\\s+"), "gi")),
  );
  if (!found.length) return undefined;
  const insideUrl = found.filter((entry) => isInsideUrl(text, entry.index));
  const outsideUrl = found.filter((entry) => !insideUrl.includes(entry));
  const matches = [...outsideUrl, ...insideUrl];
  const number = Math.min(
    Math.max(Math.floor(matchNumber) || 1, 1),
    matches.length,
  );
  const match = matches[number - 1];
  const start = match.index;
  const segment = [...segments]
    .reverse()
    .find((entry) => entry.start <= start)!;
  return {
    element: segment.element,
    number,
    total: matches.length,
    outsideUrls: outsideUrl.length,
    line: getLine(text, start, start + match[0].length),
    context: text
      .slice(
        Math.max(0, start - CONTEXT_CHARS),
        start + match[0].length + CONTEXT_CHARS,
      )
      .trim(),
  };
}
