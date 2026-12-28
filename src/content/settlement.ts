import {
  collectDomContexts,
  getHitElement,
  getMappedElement,
  isVisibleElement,
  queryAllInContexts,
} from "./domMap";
import type {
  AgentAction,
  PageSettlementSignals,
  SettlementEvidence,
  SettlingAfter,
} from "../shared/types";

type DomContexts = ReturnType<typeof collectDomContexts>;

interface PageText {
  content: string;
  container: Element;
}

interface LoadingSigns {
  isBusy: boolean;
  indicators: number;
  progressBars: number;
}

interface TrackedAction {
  url: string;
  texts: Set<string>;
  enabledControls: number;
  loading: LoadingSigns;
  filledRows: number;
  target?: HTMLElement;
  targetText: string;
  targetDisabled: boolean;
}

// Where to look for content, as fractions of the screen: away from menus and sidebars.
const CONTENT_COLUMNS = [0.35, 0.5, 0.65];
const CONTENT_ROWS = Array.from({ length: 12 }, (_, row) => 0.2 + row * 0.06);
const MIN_FILLED_ROWS = 3;
const MAX_STATUS_TEXT_CHARS = 80;
const ENABLED_CONTROL_SELECTOR =
  "input:enabled,textarea:enabled,select:enabled,button:enabled,a[href]";
const BUSY_SELECTOR =
  '[aria-busy="true"],[role="progressbar"]:not([aria-valuenow]),progress:not([value])';
const PROGRESS_SELECTOR = '[role="progressbar"][aria-valuenow],progress[value]';
const LOADING_INDICATOR_SELECTOR = [
  ...["spinner", "skeleton", "shimmer", "loading", "loader"].flatMap((name) => [
    `[class*="${name}" i]`,
    `img[src*="${name}" i]`,
  ]),
  "#nprogress",
  ".turbo-progress-bar",
].join(",");
const LOADING_TEXT =
  /^\W{0,3}loading\b|\b(?:loading|saving|submitting|sending|processing|searching|fetching|updating|uploading|verifying|checking|generating|calculating|redirecting|signing in|logging in)\b.*(?:\.{2,}|…)|\bplease wait\b|\bjust a moment\b/i;

// Undefined until the first action in this document.
let trackedAction: TrackedAction | "untracked" | undefined;
let completedRequests = 0;

countCompletedRequests();

// Remembers how the page looks right before an action, so that later checks can tell
// whether the page responded to it. Without an action, it only drops the old snapshot.
export function trackPageResponse(action: AgentAction | undefined): void {
  if (!action) {
    trackedAction = "untracked";
    return;
  }
  const contexts = collectDomContexts();
  const target = action.elementId
    ? getMappedElement(action.elementId)
    : undefined;
  trackedAction = {
    url: location.href,
    texts: new Set(
      readTexts(contexts)
        .filter(({ container }) => isVisibleElement(container))
        .map(getComparableText),
    ),
    enabledControls: countEnabledControls(contexts),
    loading: findLoadingSigns(contexts),
    filledRows: countFilledRows(),
    target,
    targetText: getElementText(target),
    targetDisabled: isUnavailable(target),
  };
}

export function readSettlementSignals(
  settlingAfter: SettlingAfter,
): PageSettlementSignals {
  return { evidence: findEvidence(settlingAfter), completedRequests };
}

function findEvidence(
  settlingAfter: SettlingAfter,
): SettlementEvidence | undefined {
  // An interaction in a document without any action must have loaded that document.
  if (settlingAfter === "navigation" || !trackedAction) {
    return findNewViewEvidence(collectDomContexts());
  }
  return trackedAction === "untracked"
    ? undefined
    : findResponseEvidence(collectDomContexts(), trackedAction);
}

function findNewViewEvidence(
  contexts: DomContexts,
): SettlementEvidence | undefined {
  const loading = findLoadingSigns(contexts);
  return !loading.isBusy &&
    loading.indicators === 0 &&
    countFilledRows() >= MIN_FILLED_ROWS
    ? "new-view"
    : undefined;
}

function findResponseEvidence(
  contexts: DomContexts,
  action: TrackedAction,
): SettlementEvidence | undefined {
  // A new URL in the same document usually means that more content is on its way.
  if (location.href !== action.url || isTargetPending(action)) {
    return undefined;
  }
  const loading = findLoadingSigns(contexts);
  if (
    loading.isBusy ||
    loading.indicators > action.loading.indicators ||
    loading.progressBars > action.loading.progressBars ||
    (action.filledRows > 0 && countFilledRows() === 0)
  ) {
    return undefined;
  }
  const responded =
    countEnabledControls(contexts) > action.enabledControls ||
    readTexts(contexts).some(
      (text) =>
        !action.texts.has(getComparableText(text)) &&
        // Hover and focus tooltips say nothing about the result of an action.
        !text.container.closest('[role="tooltip"]') &&
        isVisibleElement(text.container),
    );
  return responded ? "responded" : undefined;
}

// A clicked control that disables or relabels itself ("Submitting") is usually
// still working.
function isTargetPending(action: TrackedAction): boolean {
  if (!action.target?.isConnected) {
    return false;
  }
  if (isUnavailable(action.target) && !action.targetDisabled) {
    return true;
  }
  const text = getElementText(action.target);
  return text !== action.targetText && !text.includes("\n");
}

function isUnavailable(element: HTMLElement | undefined): boolean {
  return Boolean(element?.matches(':disabled,[aria-disabled="true"]'));
}

function getElementText(element: HTMLElement | undefined): string {
  return (element?.innerText || element?.textContent || "").trim();
}

function countEnabledControls(contexts: DomContexts): number {
  return queryAllInContexts(contexts, ENABLED_CONTROL_SELECTOR).length;
}

function findLoadingSigns(contexts: DomContexts): LoadingSigns {
  return {
    isBusy:
      queryAllInContexts(contexts, BUSY_SELECTOR).some(isVisibleElement) ||
      readTexts(contexts).some(
        ({ content, container }) =>
          content.length <= MAX_STATUS_TEXT_CHARS &&
          LOADING_TEXT.test(content) &&
          isVisibleElement(container),
      ),
    indicators:
      queryAllInContexts(contexts, LOADING_INDICATOR_SELECTOR).filter(
        isVisibleElement,
      ).length +
      contexts.roots.reduce(
        (count, { root }) => count + countEndlessAnimations(root),
        0,
      ),
    progressBars: queryAllInContexts(contexts, PROGRESS_SELECTOR).filter(
      isVisibleElement,
    ).length,
  };
}

// Counts the rows in the middle of the screen that show text or a control. Many pages
// draw their menus first and leave this area blank until the content arrives.
function countFilledRows(): number {
  return CONTENT_ROWS.filter((y) =>
    CONTENT_COLUMNS.some((x) =>
      showsContent(getHitElement(document, innerWidth * x, innerHeight * y)),
    ),
  ).length;
}

function showsContent(element: Element | null): boolean {
  if (!element) {
    return false;
  }
  const hasOwnText = [...element.childNodes].some(
    (node) => node.nodeType === Node.TEXT_NODE && node.nodeValue?.trim(),
  );
  return (
    (hasOwnText && isVisibleElement(element)) ||
    element.closest("a[href],button,input,select,textarea") !== null
  );
}

// Spinners and skeletons often have no recognizable name, but they animate forever.
function countEndlessAnimations(root: Document | ShadowRoot): number {
  return (root.getAnimations?.() || []).filter(
    (animation) =>
      animation.playState === "running" &&
      animation.effect?.getTiming().iterations === Infinity,
  ).length;
}

// Reads text node by node, because innerText joins neighboring words into one.
function readTexts(contexts: DomContexts): PageText[] {
  const texts: PageText[] = [];
  for (const { root } of contexts.roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const { data, parentElement } = walker.currentNode as Text;
      const content = data.replace(/\s+/g, " ").trim();
      if (content && parentElement) {
        texts.push({ content, container: parentElement });
      }
    }
  }
  return texts;
}

// Digits are masked so that clocks and countdowns do not look like a response.
function getComparableText({ content }: PageText): string {
  return content.replace(/\d+/g, "#");
}

// The browser reports requests only once they finish. A recent one still means the
// page may be working through a chain of requests.
function countCompletedRequests(): void {
  try {
    new PerformanceObserver((list) => {
      completedRequests += list
        .getEntries()
        .filter((entry) =>
          /^(?:fetch|xmlhttprequest|script)$/.test(
            (entry as PerformanceResourceTiming).initiatorType,
          ),
        ).length;
    }).observe({ type: "resource" });
  } catch {
    // Without resource timing, settlement relies on page changes alone.
  }
}
