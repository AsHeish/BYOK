import { toFrameElementId } from "../shared/frames";
import { isPageTimeout } from "./wait";
import type { FrameGuardState, FullPageDocument, PageFrameInfo, PageObservation } from "../shared/types";
import { sendTabMessage, tryInjectContentScript, withPageTimeout } from "./chromeAsync";

const MAX_EMBEDDED_FRAMES = 5;
const MIN_FRAME_WIDTH = 80;
const MIN_FRAME_HEIGHT = 30;
// Keeps a frame's controls in the prompt when the page around it has many of its own.
const TOP_ELEMENTS_BEFORE_FRAMES = 40;
const MAX_ELEMENTS_PER_FRAME = 60;
// The page around a frame is still usable, so a stuck frame must not hold it up for long.
const FRAME_TIMEOUT_MS = 5_000;

export interface EmbeddedFrame {
  frameId: number;
  url: string;
}

// Finds frames that the top page's script cannot read: visible ones whose parent is
// from another site. Same-origin frames below them are covered by their own script.
export async function listEmbeddedFrames(tabId: number): Promise<EmbeddedFrame[]> {
  try {
    const results = await withPageTimeout(tabId, chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => ({
        separate: window !== window.top && window.frameElement === null,
        url: location.href,
        width: innerWidth,
        height: innerHeight,
      }),
    }), FRAME_TIMEOUT_MS);
    return results
      .flatMap(({ frameId, result }) =>
        frameId !== 0 && result?.separate && result.width >= MIN_FRAME_WIDTH && result.height >= MIN_FRAME_HEIGHT
          ? [{ frameId, url: result.url, area: result.width * result.height }]
          : [])
      .sort((a, b) => b.area - a.area)
      .slice(0, MAX_EMBEDDED_FRAMES)
      .map(({ frameId, url }) => ({ frameId, url }));
  } catch {
    return [];
  }
}

export async function addEmbeddedFrames(
  tabId: number,
  top: PageObservation,
  observationTokenLimit: number,
): Promise<PageObservation> {
  if (!top.frames?.some((frame) => !frame.accessible)) return top;
  const frames = await listEmbeddedFrames(tabId);
  const observed = await Promise.all(frames.map(async (frame) => {
    const page = await readFrame<PageObservation>(tabId, frame.frameId, { type: "CONTENT_OBSERVE", observationTokenLimit });
    return page?.documentId && Array.isArray(page.elements) ? { ...frame, page } : undefined;
  }));
  return mergeFrameObservations(top, observed.filter((entry) => entry !== undefined), observationTokenLimit);
}

export function mergeFrameObservations(
  top: PageObservation,
  frames: Array<EmbeddedFrame & { page: PageObservation }>,
  observationTokenLimit: number,
): PageObservation {
  if (!frames.length) return top;
  const frameGuards: Record<number, FrameGuardState> = {};
  const unreadable = (top.frames || []).filter((frame) => !frame.accessible);
  const frameInfos: PageFrameInfo[] = (top.frames || []).filter((frame) => frame.accessible);
  const frameElements: PageObservation["elements"] = [];
  const frameTexts: string[] = [];
  // About half of the prompt budget holds text, and the frames share part of it.
  const textBudget = observationTokenLimit * 2;
  const frameTextBudget = Math.floor((textBudget * 0.5) / frames.length);
  let elementCount = top.interactiveElementCount ?? top.elements.length;

  for (const { frameId, page } of frames) {
    const id = `f${frameId}`;
    const label = `${id} ${shortUrl(page.url)}`;
    frameGuards[frameId] = { documentId: page.documentId!, formState: page.formState, url: page.url };
    const listed = unreadable.findIndex((frame) => sameOrigin(frame.url, page.url));
    if (listed >= 0) unreadable.splice(listed, 1);
    frameInfos.push({ id, title: page.title || undefined, url: page.url, accessible: true });
    frameElements.push(...page.elements.slice(0, MAX_ELEMENTS_PER_FRAME).map((element) => ({
      ...element,
      id: toFrameElementId(frameId, element.id),
      frameContext: element.frameContext ? `${label} > ${element.frameContext}` : label,
    })));
    elementCount += page.interactiveElementCount ?? page.elements.length;
    if (page.text.trim()) frameTexts.push(`[Embedded frame ${label}]\n${page.text.slice(0, frameTextBudget)}`);
  }

  const frameText = frameTexts.join("\n\n");
  return {
    ...top,
    frameGuards,
    isLoading: top.isLoading || frames.some(({ page }) => page.isLoading),
    text: frameText ? `${top.text.slice(0, Math.max(0, textBudget - frameText.length))}\n\n${frameText}` : top.text,
    elements: [
      ...top.elements.slice(0, TOP_ELEMENTS_BEFORE_FRAMES),
      ...frameElements,
      ...top.elements.slice(TOP_ELEMENTS_BEFORE_FRAMES),
    ],
    interactiveElementCount: elementCount,
    frames: [...frameInfos, ...unreadable],
  };
}

export async function addFrameDocuments(tabId: number, top: FullPageDocument): Promise<FullPageDocument> {
  const frames = await listEmbeddedFrames(tabId);
  const documents = await Promise.all(frames.map(({ frameId }) =>
    readFrame<FullPageDocument>(tabId, frameId, { type: "CONTENT_READ_PAGE" })));
  const readable = documents.filter((page): page is FullPageDocument => Boolean(page?.markdown?.trim()));
  if (!readable.length) return top;
  return {
    ...top,
    markdown: [top.markdown, ...readable.map((page) => `## Embedded frame: ${page.title || shortUrl(page.url)}\n\n${page.markdown}`)].join("\n\n"),
    sourceCharacters: readable.reduce((sum, page) => sum + page.sourceCharacters, top.sourceCharacters),
    truncated: top.truncated || readable.some((page) => page.truncated),
  };
}

async function readFrame<T>(
  tabId: number,
  frameId: number,
  message: Parameters<typeof sendTabMessage>[1],
): Promise<T | undefined> {
  try {
    return await sendTabMessage<T>(tabId, message, frameId, FRAME_TIMEOUT_MS);
  } catch (error) {
    if (isPageTimeout(error)) return undefined;
    try {
      await tryInjectContentScript(tabId, frameId);
      return await sendTabMessage<T>(tabId, message, frameId, FRAME_TIMEOUT_MS);
    } catch {
      // A frame can disappear or refuse scripts. The rest of the page is still usable.
      return undefined;
    }
  }
}

function sameOrigin(left: string | undefined, right: string): boolean {
  try {
    return new URL(left || "").origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function shortUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname}`.slice(0, 80);
  } catch {
    return value.slice(0, 80);
  }
}
