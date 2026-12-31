import {
  extractPageData,
  findClickTarget,
  getDocumentId,
  getElementFingerprint,
  getFormStateFingerprint,
  getHitElement,
  getMappedElement,
  getScrollContainer,
  observePage,
} from "./domMap";
import { findInPage } from "./findInPage";
import { trackPageResponse } from "./settlement";
import {
  AGENT_KEY_LIST,
  KEY_CODES,
  normalizeAgentKey,
  type AgentKey,
} from "../shared/keys";
import type { AgentAction, ContentActionResult } from "../shared/types";

type ElementLookup =
  | { ok: true; value: HTMLElement }
  | { ok: false; message: string; recoverable?: boolean };
type TextEditableElement = HTMLInputElement | HTMLTextAreaElement | HTMLElement;
interface StagedUploadFile {
  id: string;
  name: string;
  type: string;
  size: number;
  dataUrl: string;
  createdAt: number;
}

type HtmlConstructorName =
  | "HTMLElement"
  | "HTMLInputElement"
  | "HTMLTextAreaElement"
  | "HTMLSelectElement"
  | "HTMLButtonElement"
  | "HTMLAnchorElement"
  | "HTMLLabelElement";

type QueryRoot = Document | ShadowRoot;
const STAGED_UPLOAD_FILE_KEY = "byokAgentStagedUploadFile";
const consumedGuards = new Set<string>();

const textEditableSelector = [
  "input:not([type='hidden']):not([type='button']):not([type='submit']):not([type='reset']):not([type='checkbox']):not([type='radio']):not([type='file'])",
  "textarea",
  "[contenteditable='true']",
].join(",");

const fileInputSelector = "input[type='file']";

const keyboardFocusableSelector = [
  textEditableSelector,
  "select:not([disabled])",
  "button:not([disabled])",
  "a[href]",
  "[role='button']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='switch']",
  "[role='combobox']",
  "[role='textbox']",
  "[tabindex]:not([tabindex='-1'])",
  ".MuiInputBase-root",
  ".MuiOutlinedInput-root",
  ".MuiFilledInput-root",
  ".MuiFormControl-root",
  ".MuiAutocomplete-root",
  ".MuiSelect-root",
].join(",");

const editableContextSelector = [
  "form",
  "[role='form']",
  "label",
  "[class*='question']",
  "[class*='Question']",
  "[class*='problem']",
  "[class*='Problem']",
  "[class*='answer']",
  "[class*='Answer']",
  ".MuiFormControl-root",
  ".MuiInputBase-root",
  ".MuiOutlinedInput-root",
  ".MuiFilledInput-root",
  ".MuiAutocomplete-root",
].join(",");

export async function executeAction(
  action: AgentAction,
  trackResponse = false,
  trusted = false,
): Promise<ContentActionResult> {
  if (action.guard) {
    const refusal = validateActionGuard(action);
    if (refusal)
      return {
        ok: false,
        recoverable: true,
        notExecuted: true,
        message: refusal,
      };
    consumedGuards.add(action.guard.id);
  }
  if (!["navigate", "extract", "ask_user", "done"].includes(action.type)) {
    trackPageResponse(trackResponse ? action : undefined);
  }
  switch (action.type) {
    case "click":
      return withFreshObservation(
        clickElement(action.elementId, action.checked, trusted),
        action,
      );

    case "multi_click":
      return withFreshObservation(
        clickMultipleElements(action.elementIds, action.checked),
        action,
      );

    case "drag":
      return withFreshObservation(
        dragElementToTarget(action.elementId, action.targetElementId),
        action,
      );

    case "multi_drag":
      return withFreshObservation(
        dragMultipleElementsToTargets(action.dragPairs),
        action,
      );

    case "upload_file":
      return withFreshObservation(
        uploadStagedFile(action.elementId, action.fileId),
      );

    case "fill":
    case "type":
      return withFreshObservation(
        typeIntoElement(action.elementId, action.text || "", action, trusted),
        action,
      );

    case "select":
      return withFreshObservation(
        selectOption(action.elementId, action.text || ""),
        action,
      );

    case "press_key":
      return withFreshObservation(
        pressKey(action.key || action.text || "", action.elementId, trusted),
        action,
      );

    case "hover":
      return withFreshObservation(
        hoverElement(action.elementId, trusted),
        action,
      );

    case "click_at":
      return withFreshObservation(clickAtPoint(action, trusted), action);

    case "scroll":
      return withFreshObservation(
        scrollPage(action.direction || "down"),
        action,
      );

    case "find_in_page":
      return withFreshObservation(
        scrollToText(action.text || "", action.matchNumber),
        action,
      );

    case "navigate":
      return navigateTo(action.url);

    case "extract":
      return {
        ok: true,
        message: "Extracted structured page data.",
        data: extractPageData(),
        observation: observePage(),
      };

    case "ask_user":
    case "done":
      return {
        ok: true,
        message: action.text || action.type,
        observation: observePage(),
      };

    default:
      return {
        ok: false,
        message: `Unsupported action: ${(action as AgentAction).type}`,
      };
  }
}

function validateActionGuard(
  action: AgentAction,
  afterFocus = false,
): string | undefined {
  const guard = action.guard!;
  if (!afterFocus && consumedGuards.has(guard.id))
    return "This action was already attempted. Observe before choosing another action.";
  if (guard.documentId !== getDocumentId() || guard.url !== location.href)
    return "The document changed. Observe before acting.";
  if (guard.formState && guard.formState !== getFormStateFingerprint())
    return "Form values changed. Observe before acting.";
  const targetIds = [
    action.elementId,
    ...(action.elementIds || []),
    action.targetElementId,
    ...(action.dragPairs || []).flatMap((pair) => [
      pair.elementId,
      pair.targetElementId,
    ]),
  ].filter((id): id is string => Boolean(id));
  for (const id of targetIds) {
    const target = getMappedElement(id);
    if (
      !target?.isConnected ||
      !guard.targets[id] ||
      getElementFingerprint(target) !== guard.targets[id]
    ) {
      return "The selected target or its context changed. Observe before acting.";
    }
    const choiceClick =
      (action.type === "click" || action.type === "multi_click") &&
      isInputElement(target) &&
      (target.type === "radio" || target.type === "checkbox");
    const surface = choiceClick ? getChoiceClickSurface(target) : target;
    if (
      isDisabled(target) ||
      !isVisibleElement(surface) ||
      target.closest('[inert],[aria-hidden="true"],[aria-disabled="true"]')
    ) {
      return "The selected target is not available for automatic interaction.";
    }
    if (
      (action.type === "fill" || action.type === "type") &&
      (target.hasAttribute("readonly") ||
        target.getAttribute("aria-readonly") === "true")
    ) {
      return "The selected field is read-only.";
    }
    const view = target.ownerDocument.defaultView;
    if (!view) return "The target document is no longer available.";
    let rect = surface.getBoundingClientRect();
    if (
      rect.left + rect.width / 2 < 0 ||
      rect.top + rect.height / 2 < 0 ||
      rect.left + rect.width / 2 >= view.innerWidth ||
      rect.top + rect.height / 2 >= view.innerHeight
    ) {
      surface.scrollIntoView({
        block: "center",
        inline: "nearest",
        behavior: "instant",
      });
      rect = surface.getBoundingClientRect();
      if (
        !target.isConnected ||
        getElementFingerprint(target) !== guard.targets[id]
      )
        return "The selected target changed while scrolling into view.";
    }
    const clientX = rect.left + rect.width / 2;
    const clientY = rect.top + rect.height / 2;
    if (
      clientX < 0 ||
      clientY < 0 ||
      clientX >= view.innerWidth ||
      clientY >= view.innerHeight
    ) {
      return "The selected target is outside the viewport.";
    }
    if (view !== window) {
      const frame = view.frameElement;
      if (!frame?.isConnected) return "The target frame changed.";
      const frameRect = frame.getBoundingClientRect();
      if (
        frame.ownerDocument.elementFromPoint(
          frameRect.left + frameRect.width / 2,
          frameRect.top + frameRect.height / 2,
        ) !== frame
      ) {
        return "The target frame is covered by another element.";
      }
    }
    let hit = getHitElement(target.ownerDocument, clientX, clientY);
    if (isTargetHit(target, hit, choiceClick)) continue;
    // Inner scroll containers and sticky bars can hide a target whose center is inside the window.
    surface.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: "instant",
    });
    if (
      !target.isConnected ||
      getElementFingerprint(target) !== guard.targets[id]
    )
      return "The selected target changed while scrolling into view.";
    const retryRect = surface.getBoundingClientRect();
    const retryX = retryRect.left + retryRect.width / 2;
    const retryY = retryRect.top + retryRect.height / 2;
    const retryInView =
      retryX >= 0 &&
      retryY >= 0 &&
      retryX < view.innerWidth &&
      retryY < view.innerHeight;
    hit = retryInView
      ? getHitElement(target.ownerDocument, retryX, retryY)
      : null;
    if (!isTargetHit(target, hit, choiceClick)) {
      console.warn("[BYOK Agent] Guarded target is covered.", {
        action: action.type,
        elementId: id,
        target,
        hit,
        point: { x: retryX, y: retryY },
        targetRect: retryRect,
        viewport: { width: view.innerWidth, height: view.innerHeight },
      });
      return `The selected target is covered by ${describeHitElement(hit)} at (${Math.round(retryX)}, ${Math.round(retryY)}), even after scrolling it into view.`;
    }
  }
  return undefined;
}

function isTargetHit(
  target: HTMLElement,
  hit: Element | null,
  choiceClick: boolean,
): boolean {
  if (!hit) return false;
  if (target.contains(hit)) return true;
  const hitLabel = hit.closest("label");
  return (
    choiceClick &&
    hitLabel !== null &&
    isLabelElement(hitLabel) &&
    hitLabel.control === target
  );
}

function describeHitElement(element: Element | null): string {
  if (!element) return "nothing hit-testable";
  const id = element.id ? `#${element.id.slice(0, 40)}` : "";
  const classes =
    typeof element.className === "string"
      ? element.className
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((name) => `.${name.slice(0, 40)}`)
          .join("")
      : "";
  const role = element.getAttribute("role");
  const text = (element.getAttribute("aria-label") || element.textContent || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
  return `<${element.tagName.toLowerCase()}${id}${classes}${role ? ` role=${role}` : ""}>${text ? ` "${text}"` : ""}`;
}

async function withFreshObservation(
  resultOrPromise: ContentActionResult | Promise<ContentActionResult>,
  action?: AgentAction,
): Promise<ContentActionResult> {
  const result = await resultOrPromise;
  if (!result.ok) {
    if (result.recoverable) {
      return {
        ...result,
        observation: observePage(),
      };
    }
    return result;
  }

  // The background sends the real input and then observes the page itself.
  if (result.trustedInput) return result;

  if (action?.guard) await waitForInteraction(action);
  else await sleep(120);
  return {
    ...result,
    observation: observePage(),
  };
}

async function waitForInteraction(action: AgentAction): Promise<void> {
  const target = action.elementId
    ? getMappedElement(action.elementId)
    : undefined;
  const owner = target?.ownerDocument || document;
  const view = owner.defaultView || window;
  const autocomplete =
    action.type === "fill" &&
    (target?.getAttribute("role") === "combobox" ||
      target?.hasAttribute("aria-autocomplete"));
  await new Promise<void>((resolve) => {
    let frame: number | undefined;
    let frames = 0;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      view.clearTimeout(deadline);
      if (frame !== undefined) view.cancelAnimationFrame(frame);
      resolve();
    };
    const deadline = view.setTimeout(finish, autocomplete ? 200 : 80);
    const check = () => {
      frames += 1;
      const ids = (
        target?.getAttribute("aria-controls") ||
        target?.getAttribute("aria-owns") ||
        ""
      )
        .split(/\s+/)
        .filter(Boolean);
      const roots: ParentNode[] = ids.length
        ? ids
            .map((id) => owner.getElementById(id))
            .filter((element): element is HTMLElement => Boolean(element))
        : [owner];
      const ready =
        !autocomplete ||
        roots.some((root) =>
          Array.from(
            root.querySelectorAll<HTMLElement>('[role="option"]'),
          ).some(isVisibleElement),
        );
      if (frames >= 2 && ready) finish();
      else frame = view.requestAnimationFrame(check);
    };
    if (typeof view.requestAnimationFrame === "function")
      frame = view.requestAnimationFrame(check);
  });
}

function clickElement(
  elementId?: string,
  checked?: boolean,
  trusted = false,
): ContentActionResult {
  const lookup = requireElement(elementId);
  if (!lookup.ok) {
    return lookup;
  }

  const element = lookup.value;
  const target = getBestActivationTarget(element);
  const current = getChoiceState(target);
  const nativeChoice =
    isInputElement(target) &&
    (target.type === "checkbox" || target.type === "radio");
  // A repeated click must not undo an answer, so unticking has to be asked for.
  const wanted = checked ?? (nativeChoice ? true : undefined);
  if (checked !== undefined && current === checked) {
    return {
      ok: true,
      message: `${describeElement(target)} is already ${current ? "selected" : "not selected"}, so it was not clicked.`,
    };
  }
  if (nativeChoice && current && wanted) {
    return {
      ok: true,
      message: `${describeElement(target)} is already selected, so it was not clicked.${
        target.type === "checkbox"
          ? " To untick it, use click with checked=false."
          : ""
      }`,
    };
  }
  if (checked === false && isInputElement(target) && target.type === "radio") {
    return {
      ok: false,
      recoverable: true,
      notExecuted: true,
      message:
        "A radio option cannot be unticked. Select another option instead.",
    };
  }

  const message = `${checked === false ? "Unticked" : "Clicked"} ${describeElement(element)}.`;
  // A real click would open a native list or file dialog, which the agent cannot use.
  const opensNativeUi =
    isSelectElement(target) ||
    (isInputElement(target) && target.type === "file");
  if (trusted && !opensNativeUi) {
    const surface = getChoiceClickSurface(target);
    prepareElement(surface);
    return {
      ok: true,
      message,
      trustedInput: { kind: "click", ...getWindowPoint(surface) },
    };
  }
  activateElement(element, wanted);
  return { ok: true, message };
}

function hoverElement(
  elementId: string | undefined,
  trusted: boolean,
): ContentActionResult {
  const lookup = requireElement(elementId);
  if (!lookup.ok) return lookup;
  const element = lookup.value;
  element.scrollIntoView({
    block: "center",
    inline: "center",
    behavior: "instant",
  });
  const message = `Pointed at ${describeElement(element)}. Anything it opened is in the new observation.`;
  if (trusted)
    return {
      ok: true,
      message,
      trustedInput: { kind: "hover", ...getWindowPoint(element) },
    };

  const { clientX, clientY } = getElementCenter(element);
  const init: PointerEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    pointerType: "mouse",
    view: element.ownerDocument.defaultView,
  };
  element.dispatchEvent(new PointerEvent("pointerover", init));
  element.dispatchEvent(new MouseEvent("mouseover", init));
  // Enter events do not bubble, so every ancestor gets its own, from the outside in.
  const ancestors: Element[] = [];
  for (let node: Element | null = element; node; node = node.parentElement)
    ancestors.unshift(node);
  for (const node of ancestors) {
    node.dispatchEvent(
      new PointerEvent("pointerenter", { ...init, bubbles: false }),
    );
    node.dispatchEvent(
      new MouseEvent("mouseenter", { ...init, bubbles: false }),
    );
  }
  element.dispatchEvent(new PointerEvent("pointermove", init));
  element.dispatchEvent(new MouseEvent("mousemove", init));
  return { ok: true, message };
}

export interface PointTarget {
  element: HTMLElement;
  clientX: number;
  clientY: number;
}

// Finds what a click_at position hits, looking inside same-origin frames.
export function getPointTarget(action: AgentAction): PointTarget | undefined {
  let clientX = Math.min(
    ((action.x ?? 0) / 1000) * window.innerWidth,
    window.innerWidth - 1,
  );
  let clientY = Math.min(
    ((action.y ?? 0) / 1000) * window.innerHeight,
    window.innerHeight - 1,
  );
  let element = getHitElement(document, clientX, clientY);
  while (
    isHtmlElement(element) &&
    isIframeElement(element) &&
    element.contentDocument
  ) {
    const rect = element.getBoundingClientRect();
    clientX -= rect.left + element.clientLeft;
    clientY -= rect.top + element.clientTop;
    element = getHitElement(element.contentDocument, clientX, clientY);
  }
  // Icons are often SVG shapes inside the control.
  if (element && !isHtmlElement(element))
    element = element.closest("svg")?.parentElement || null;
  return isHtmlElement(element) ? { element, clientX, clientY } : undefined;
}

function clickAtPoint(
  action: AgentAction,
  trusted: boolean,
): ContentActionResult {
  const target = getPointTarget(action);
  if (!target) {
    return {
      ok: false,
      recoverable: true,
      notExecuted: true,
      message: "Nothing on the page can be clicked at that position.",
    };
  }
  const { element, clientX, clientY } = target;
  if (isIframeElement(element)) {
    return {
      ok: false,
      recoverable: true,
      notExecuted: true,
      message:
        "That position is inside an embedded frame from another site. Use the frame's element IDs instead.",
    };
  }
  const message = `Clicked ${describeElement(element)} at the given position.`;
  if (trusted) {
    return {
      ok: true,
      message,
      trustedInput: {
        kind: "click",
        x: ((action.x ?? 0) / 1000) * window.innerWidth,
        y: ((action.y ?? 0) / 1000) * window.innerHeight,
      },
    };
  }
  element
    .closest<HTMLElement>(
      "a[href],button,input,select,textarea,[tabindex],[contenteditable='true']",
    )
    ?.focus({ preventScroll: true });
  dispatchPointerSequence(element, { clientX, clientY });
  element.dispatchEvent(
    new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX,
      clientY,
      detail: 1,
      view: element.ownerDocument.defaultView,
    }),
  );
  return { ok: true, message };
}

// The element's center in the coordinates of this script's window.
function getWindowPoint(element: HTMLElement): { x: number; y: number } {
  const { clientX, clientY } = getElementCenter(element);
  let x = clientX;
  let y = clientY;
  let view = element.ownerDocument.defaultView;
  while (view && view !== window) {
    const frame: Element | null = view.frameElement;
    if (!frame) break;
    const rect = frame.getBoundingClientRect();
    x += rect.left + frame.clientLeft;
    y += rect.top + frame.clientTop;
    view = frame.ownerDocument.defaultView;
  }
  return { x, y };
}

async function clickMultipleElements(
  elementIds?: string[],
  checked = true,
): Promise<ContentActionResult> {
  const uniqueElementIds = Array.from(new Set(elementIds || [])).filter(
    Boolean,
  );
  if (uniqueElementIds.length === 0) {
    return {
      ok: false,
      message: "multi_click requires at least one elementId in elementIds.",
    };
  }

  const elements: HTMLElement[] = [];
  for (const elementId of uniqueElementIds) {
    const lookup = requireElement(elementId);
    if (!lookup.ok) {
      return {
        ok: false,
        recoverable: lookup.recoverable,
        message: `Could not multi-click ${elementId}: ${lookup.message}`,
      };
    }
    elements.push(lookup.value);
  }

  const clicked: string[] = [];
  const skipped: string[] = [];
  for (const element of elements) {
    const target = getBestActivationTarget(element);
    if (getChoiceState(target) === checked) {
      skipped.push(describeElement(target));
      continue;
    }

    activateElement(element, checked);
    clicked.push(describeElement(target));
    await sleep(80);
  }

  const skippedMessage = skipped.length
    ? ` Skipped already ${checked ? "selected" : "unselected"}: ${skipped.join(", ")}.`
    : "";
  return {
    ok: true,
    message: `${checked ? "Selected" : "Unselected"} ${clicked.length} option${clicked.length === 1 ? "" : "s"}: ${clicked.join(", ") || "none"}.${skippedMessage}`,
  };
}

async function dragElementToTarget(
  sourceElementId: string | undefined,
  targetElementId: string | undefined,
): Promise<ContentActionResult> {
  const sourceLookup = requireElement(sourceElementId);
  if (!sourceLookup.ok) {
    return sourceLookup;
  }

  const targetLookup = requireElement(targetElementId);
  if (!targetLookup.ok) {
    return targetLookup;
  }

  const source = sourceLookup.value;
  const target = targetLookup.value;

  prepareElement(source);
  await sleep(80);
  const startPoint = getElementCenter(source);
  const dataTransfer = createDragDataTransfer(source);

  dispatchPointerDragEvent(source, "pointerdown", startPoint, true);
  dispatchMouseDragEvent(source, "mousedown", startPoint, true);
  dispatchDragEvent(source, "dragstart", dataTransfer, startPoint);

  prepareElement(target);
  await sleep(80);
  const endPoint = getElementCenter(target);

  for (const point of interpolatePoints(startPoint, endPoint, 8)) {
    const hoverTarget =
      getElementAtPoint(point, source.ownerDocument) || target;
    dispatchPointerDragEvent(hoverTarget, "pointermove", point, true);
    dispatchMouseDragEvent(hoverTarget, "mousemove", point, true);
    dispatchDragEvent(hoverTarget, "dragover", dataTransfer, point);
    await sleep(18);
  }

  dispatchDragEvent(target, "dragenter", dataTransfer, endPoint);
  dispatchDragEvent(target, "dragover", dataTransfer, endPoint);
  dispatchDragEvent(target, "drop", dataTransfer, endPoint);
  dispatchMouseDragEvent(target, "mouseup", endPoint, false);
  dispatchPointerDragEvent(target, "pointerup", endPoint, false);
  dispatchDragEvent(source, "dragend", dataTransfer, endPoint);

  return {
    ok: true,
    message: `Dragged ${describeElement(source)} to ${describeElement(target)}.`,
  };
}

async function dragMultipleElementsToTargets(
  dragPairs: AgentAction["dragPairs"],
): Promise<ContentActionResult> {
  if (!dragPairs?.length) {
    return {
      ok: false,
      message: "multi_drag requires at least one drag pair.",
    };
  }

  const completed: string[] = [];
  for (let index = 0; index < dragPairs.length; index += 1) {
    const pair = dragPairs[index];
    const result = await dragElementToTarget(
      pair.elementId,
      pair.targetElementId,
    );
    if (!result.ok) {
      return {
        ok: false,
        recoverable: result.recoverable,
        message: `Could not finish multi_drag pair ${index + 1}: ${result.message}`,
      };
    }

    completed.push(result.message.replace(/\.$/, ""));
    await sleep(140);
  }

  return {
    ok: true,
    message: `Completed ${completed.length} drag/drop action${completed.length === 1 ? "" : "s"}: ${completed.join("; ")}.`,
  };
}

async function uploadStagedFile(
  elementId: string | undefined,
  fileId: string | undefined,
): Promise<ContentActionResult> {
  const stagedFiles = await loadStagedUploadFiles();
  if (stagedFiles.length === 0) {
    return {
      ok: false,
      recoverable: true,
      message:
        "No staged upload file is available. Choose a file in the side panel before using upload_file.",
    };
  }

  const stagedFile = fileId
    ? stagedFiles.find((file) => file.id === fileId)
    : stagedFiles[0];
  if (!stagedFile) {
    const available = stagedFiles.map((f) => `${f.id} (${f.name})`).join(", ");
    return {
      ok: false,
      recoverable: true,
      message: `The requested staged file ${fileId} is not available. Current staged files: ${available}.`,
    };
  }

  const lookup = elementId
    ? requireElement(elementId)
    : findFirstAvailableFileInput();
  if (!lookup.ok) {
    return lookup;
  }

  const fileInput = findFileInputTarget(lookup.value);
  if (!fileInput) {
    return {
      ok: false,
      recoverable: true,
      message:
        "Could not find a file input related to the target element. Pick a visible upload button/label or input[type=file].",
    };
  }

  if (fileInput.disabled) {
    return {
      ok: false,
      recoverable: true,
      message: "The target file input is disabled.",
    };
  }

  const file = stagedFileToBrowserFile(stagedFile);
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  fileInput.files = dataTransfer.files;
  dispatchInputEvent(fileInput);
  fileInput.dispatchEvent(
    new Event("change", { bubbles: true, composed: true }),
  );

  return {
    ok: true,
    message: `Uploaded staged file "${stagedFile.name}" into ${describeElement(fileInput)}.`,
  };
}

async function typeIntoElement(
  elementId: string | undefined,
  text: string,
  action?: AgentAction,
  trusted = false,
): Promise<ContentActionResult> {
  const lookup = requireElement(elementId);
  if (!lookup.ok) {
    return lookup;
  }

  const element = lookup.value;
  const select = findSelectTarget(element);
  if (select) {
    return selectOptionFromElement(select, text);
  }

  const editable = await resolveTextEditableTarget(element);

  if (action?.guard) {
    const refusal = validateActionGuard(action, true);
    if (
      refusal ||
      (editable &&
        (editable.hasAttribute("readonly") ||
          editable.getAttribute("aria-readonly") === "true"))
    ) {
      return {
        ok: false,
        recoverable: true,
        message:
          refusal || "The focused field is read-only. Nothing was typed.",
      };
    }
  }

  if (!editable) {
    return {
      ok: false,
      recoverable: true,
      message:
        "The target element is not editable and no related editable field became active. Refreshed the page context; choose a visible empty fillable control, the focused editable field, or click the wrapper before filling.",
    };
  }

  prepareElement(editable);

  const replace = action?.replace === true;
  if (hasExistingEditableValue(editable) && !replace) {
    return skipAlreadyFilledField(editable);
  }
  const message = `${replace ? "Replaced the value of" : "Typed into"} ${describeElement(editable)}.`;
  // Date, number and similar fields do not accept inserted text.
  const acceptsText =
    !isInputElement(editable) ||
    ["text", "search", "email", "url", "tel", "password"].includes(
      editable.type,
    );
  if (trusted && text && acceptsText) {
    selectEditableContent(editable);
    return { ok: true, message, trustedInput: { kind: "text", text } };
  }

  if (isInputElement(editable)) {
    setNativeValue(editable, text);
    dispatchFormEvents(editable);
    return {
      ok: true,
      message,
    };
  }

  if (isTextAreaElement(editable)) {
    setNativeValue(editable, text);
    dispatchFormEvents(editable);
    return {
      ok: true,
      message,
    };
  }

  if (editable.isContentEditable) {
    // Rich text editors follow editing commands, not direct changes to their content.
    selectEditableContent(editable);
    if (
      !editable.ownerDocument.execCommand?.(
        text ? "insertText" : "delete",
        false,
        text,
      )
    ) {
      editable.textContent = text;
      dispatchInputEvent(editable);
    }
    return {
      ok: true,
      message,
    };
  }

  return {
    ok: false,
    recoverable: true,
    message:
      "The resolved target is not editable. Refreshed the page context; choose a current visible empty fillable control next.",
  };
}

async function resolveTextEditableTarget(
  element: HTMLElement,
): Promise<TextEditableElement | undefined> {
  const activeBefore = getDeepActiveElement(element.ownerDocument);
  const initialTarget =
    getTextEditableElement(element) ||
    getAssociatedTextEditable(element) ||
    findNestedTextEditable(element) ||
    findNearbyTextEditable(element);

  for (const activationTarget of getEditableActivationTargets(
    element,
    initialTarget,
  )) {
    activateForTyping(activationTarget);

    const activeEditable = await waitForActiveTextEditable(
      element,
      activeBefore,
      initialTarget,
      260,
    );
    if (activeEditable) {
      return activeEditable;
    }

    const currentTarget =
      getTextEditableElement(element) ||
      getAssociatedTextEditable(element) ||
      findNestedTextEditable(element) ||
      findNearbyTextEditable(element);
    if (currentTarget) {
      return currentTarget;
    }
  }

  const activeEditable = getActiveTextEditable(element.ownerDocument);
  if (
    activeEditable &&
    isLikelyEditableForTarget(
      element,
      activeEditable,
      activeBefore,
      initialTarget,
    )
  ) {
    return activeEditable;
  }

  return initialTarget || findNearbyTextEditable(element);
}

function getTextEditableElement(
  element: HTMLElement,
): TextEditableElement | undefined {
  if (!isVisibleElement(element) || isDisabled(element)) {
    return undefined;
  }

  if (isInputElement(element) && isTextEntryInput(element)) {
    return element;
  }

  if (isTextAreaElement(element) && !element.readOnly) {
    return element;
  }

  if (element.isContentEditable) {
    return element;
  }

  return undefined;
}

function hasExistingEditableValue(element: TextEditableElement): boolean {
  const currentValue = getEditableValue(element);
  return normalizeTypedValue(currentValue).length > 0;
}

function getEditableValue(element: TextEditableElement): string {
  if (isInputElement(element) || isTextAreaElement(element)) {
    return element.value;
  }

  return element.textContent || "";
}

function normalizeTypedValue(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function skipAlreadyFilledField(
  editable: TextEditableElement,
): ContentActionResult {
  return {
    ok: true,
    message: `Skipped typing because ${describeElement(editable)} already has a value. No automatic Tab or focus advance was performed. To change it, use fill with replace=true.`,
  };
}

function selectEditableContent(editable: TextEditableElement): void {
  if (isInputElement(editable) || isTextAreaElement(editable)) {
    editable.select();
    return;
  }
  editable.ownerDocument.getSelection()?.selectAllChildren(editable);
}

function findNestedTextEditable(
  element: HTMLElement,
): TextEditableElement | undefined {
  const nestedElements = queryDescendants(element, textEditableSelector);
  for (const nested of nestedElements) {
    const editable = getTextEditableElement(nested);
    if (editable) {
      return editable;
    }
  }

  return undefined;
}

function findFileInputTarget(
  element: HTMLElement,
  visited = new Set<HTMLElement>(),
): HTMLInputElement | undefined {
  if (visited.has(element)) {
    return undefined;
  }
  visited.add(element);

  if (isInputElement(element) && element.type === "file") {
    return element;
  }

  const labelControl = isLabelElement(element) ? element.control : undefined;
  if (
    labelControl &&
    isInputElement(labelControl) &&
    labelControl.type === "file"
  ) {
    return labelControl;
  }

  const closestLabel = element.closest("label");
  const closestLabelControl =
    closestLabel && isLabelElement(closestLabel)
      ? closestLabel.control
      : undefined;
  if (
    closestLabelControl &&
    isInputElement(closestLabelControl) &&
    closestLabelControl.type === "file"
  ) {
    return closestLabelControl;
  }

  const nestedFileInput = queryDescendants(element, fileInputSelector).find(
    isInputElement,
  );
  if (nestedFileInput) {
    return nestedFileInput;
  }

  for (const associatedElement of getAssociatedElements(element)) {
    const associatedFileInput = findFileInputTarget(associatedElement, visited);
    if (associatedFileInput) {
      return associatedFileInput;
    }
  }

  const nearbyFileInput = findNearbyFileInput(element);
  return nearbyFileInput;
}

function findNearbyFileInput(
  element: HTMLElement,
): HTMLInputElement | undefined {
  let bestMatch: { input: HTMLInputElement; score: number } | undefined;
  for (const input of getAvailableFileInputs(element.ownerDocument)) {
    const score = scoreNearbyEditable(element, input);
    if (!bestMatch || score > bestMatch.score) {
      bestMatch = { input, score };
    }
  }
  return bestMatch && bestMatch.score >= 25 ? bestMatch.input : undefined;
}

function findFirstAvailableFileInput(): ElementLookup {
  const inputs = getAvailableFileInputs();
  if (inputs.length === 1) {
    return { ok: true, value: inputs[0] };
  }

  return {
    ok: false,
    recoverable: true,
    message:
      inputs.length === 0
        ? "No file input was found on the page."
        : "Multiple file inputs were found. Provide the target elementId.",
  };
}

function getAvailableFileInputs(ownerDocument = document): HTMLInputElement[] {
  return queryRootDeep(ownerDocument, fileInputSelector)
    .filter(isInputElement)
    .filter((input) => !input.disabled);
}

function getAssociatedTextEditable(
  element: HTMLElement,
): TextEditableElement | undefined {
  const associatedElements = getAssociatedElements(element);
  for (const associatedElement of associatedElements) {
    const editable =
      getTextEditableElement(associatedElement) ||
      findNestedTextEditable(associatedElement);
    if (editable) {
      return editable;
    }
  }

  return undefined;
}

function getAssociatedElements(element: HTMLElement): HTMLElement[] {
  const elements: HTMLElement[] = [];
  const labelControl = isLabelElement(element) ? element.control : undefined;
  if (isHtmlElement(labelControl)) {
    elements.push(labelControl);
  }

  const closestLabel = element.closest("label");
  if (
    closestLabel &&
    isLabelElement(closestLabel) &&
    isHtmlElement(closestLabel.control)
  ) {
    elements.push(closestLabel.control);
  }

  const idReferences = [
    element.getAttribute("for"),
    element.getAttribute("aria-controls"),
    element.getAttribute("aria-owns"),
    element.getAttribute("aria-activedescendant"),
  ]
    .filter((value): value is string => Boolean(value))
    .flatMap((value) => value.split(/\s+/));

  for (const id of idReferences) {
    const referencedElement = getElementByIdNear(element, id);
    if (referencedElement) {
      elements.push(referencedElement);
    }
  }

  return uniqueElements(elements);
}

function getEditableActivationTargets(
  originalElement: HTMLElement,
  editable?: TextEditableElement,
): HTMLElement[] {
  const targets: HTMLElement[] = [];
  const labelControl = isLabelElement(originalElement)
    ? originalElement.control
    : undefined;
  if (isHtmlElement(labelControl)) {
    targets.push(originalElement);
  }

  const wrapper = editable
    ? findLikelyEditableWrapper(editable, originalElement)
    : undefined;
  if (wrapper) {
    targets.push(wrapper);
  }

  const nearestContext = originalElement.closest(editableContextSelector);
  if (
    isHtmlElement(nearestContext) &&
    isLikelyEditableWrapper(nearestContext)
  ) {
    targets.push(nearestContext);
  }

  targets.push(originalElement);

  if (editable && editable !== originalElement) {
    targets.push(editable);
  }

  return uniqueElements(targets).filter(
    (target) => isVisibleElement(target) && !isDisabled(target),
  );
}

function findLikelyEditableWrapper(
  editable: HTMLElement,
  boundary: HTMLElement,
): HTMLElement | undefined {
  let current = editable.parentElement;
  let depth = 0;

  const rootBoundary = getRootBoundaryElement(editable);
  while (current && current !== rootBoundary && depth < 5) {
    if (
      current === boundary ||
      current.contains(boundary) ||
      boundary.contains(current)
    ) {
      if (isLikelyEditableWrapper(current)) {
        return current;
      }
    }
    current = current.parentElement;
    depth += 1;
  }

  return boundary === editable ? undefined : boundary;
}

function isLikelyEditableWrapper(element: HTMLElement): boolean {
  const className = String(element.getAttribute("class") || "");
  const role = element.getAttribute("role") || "";
  return (
    isLabelElement(element) ||
    role === "textbox" ||
    role === "combobox" ||
    element.tabIndex >= 0 ||
    element.hasAttribute("onclick") ||
    /InputBase|OutlinedInput|FilledInput|FormControl|Autocomplete|Select|TextField|field|input|control/i.test(
      className,
    )
  );
}

async function waitForActiveTextEditable(
  originalElement: HTMLElement,
  activeBefore: HTMLElement | undefined,
  initialTarget: TextEditableElement | undefined,
  timeoutMs: number,
): Promise<TextEditableElement | undefined> {
  const startedAt = Date.now();

  while (Date.now() - startedAt <= timeoutMs) {
    const activeEditable = getActiveTextEditable(originalElement.ownerDocument);
    if (
      activeEditable &&
      isLikelyEditableForTarget(
        originalElement,
        activeEditable,
        activeBefore,
        initialTarget,
      )
    ) {
      return activeEditable;
    }

    await sleep(40);
  }

  return undefined;
}

function getActiveTextEditable(
  ownerDocument = document,
): TextEditableElement | undefined {
  const activeElement = getDeepActiveElement(ownerDocument);
  if (!activeElement) {
    return undefined;
  }

  return (
    getTextEditableElement(activeElement) ||
    findNestedTextEditable(activeElement)
  );
}

function isLikelyEditableForTarget(
  originalElement: HTMLElement,
  editable: TextEditableElement,
  activeBefore: HTMLElement | undefined,
  initialTarget: TextEditableElement | undefined,
): boolean {
  if (
    editable === initialTarget ||
    originalElement === editable ||
    originalElement.contains(editable)
  ) {
    return true;
  }

  const activeChanged =
    !activeBefore ||
    (editable !== activeBefore && !editable.contains(activeBefore));
  if (activeChanged) {
    return true;
  }

  return areElementsInSameEditableContext(originalElement, editable);
}

function findNearbyTextEditable(
  element: HTMLElement,
): TextEditableElement | undefined {
  let bestMatch: { editable: TextEditableElement; score: number } | undefined;

  for (const candidate of getVisibleTextEditableCandidates(element)) {
    const score = scoreNearbyEditable(element, candidate);
    if (!bestMatch || score > bestMatch.score) {
      bestMatch = { editable: candidate, score };
    }
  }

  return bestMatch && bestMatch.score >= 35 ? bestMatch.editable : undefined;
}

function getVisibleTextEditableCandidates(
  source?: HTMLElement,
): TextEditableElement[] {
  const root = getSearchRoot(source);
  const candidates = queryRootDeep(root, textEditableSelector)
    .map(getTextEditableElement)
    .filter((element): element is TextEditableElement => Boolean(element));

  return uniqueElements(candidates);
}

function scoreNearbyEditable(
  source: HTMLElement,
  candidate: TextEditableElement,
): number {
  let score = 0;

  if (source === candidate) {
    score += 500;
  }
  if (source.contains(candidate)) {
    score += 250;
  }
  if (candidate.contains(source)) {
    score += 160;
  }
  if (areElementsInSameEditableContext(source, candidate)) {
    score += 120;
  }
  if (!hasExistingEditableValue(candidate)) {
    score += 35;
  } else {
    score -= 25;
  }

  const sourceRect = source.getBoundingClientRect();
  const candidateRect = candidate.getBoundingClientRect();
  const distance = getRectDistance(sourceRect, candidateRect);
  score += Math.max(0, 140 - distance / 3);

  if (Math.abs(sourceRect.top - candidateRect.top) < 90) {
    score += 20;
  }
  if (
    candidateRect.top >= sourceRect.top - 40 &&
    candidateRect.top <= sourceRect.bottom + 180
  ) {
    score += 18;
  }

  return score;
}

function areElementsInSameEditableContext(
  a: HTMLElement,
  b: HTMLElement,
): boolean {
  const aContext = getEditableContext(a);
  const bContext = getEditableContext(b);
  return Boolean(aContext && bContext && aContext === bContext);
}

function getEditableContext(element: HTMLElement): HTMLElement | undefined {
  const context = element.closest(editableContextSelector);
  return isHtmlElement(context) ? context : undefined;
}

function getElementDistance(a: HTMLElement, b: HTMLElement): number {
  return getRectDistance(a.getBoundingClientRect(), b.getBoundingClientRect());
}

function getRectDistance(a: DOMRect, b: DOMRect): number {
  const aCenterX = a.left + a.width / 2;
  const aCenterY = a.top + a.height / 2;
  const bCenterX = b.left + b.width / 2;
  const bCenterY = b.top + b.height / 2;
  return Math.hypot(aCenterX - bCenterX, aCenterY - bCenterY);
}

function uniqueElements<T extends HTMLElement>(elements: T[]): T[] {
  const seen = new Set<T>();
  const unique: T[] = [];
  for (const element of elements) {
    if (seen.has(element)) {
      continue;
    }
    seen.add(element);
    unique.push(element);
  }
  return unique;
}

function activateForTyping(element: HTMLElement): void {
  prepareElement(element);
  dispatchPointerSequence(element);
  element.click();
}

function isTextEntryInput(element: HTMLInputElement): boolean {
  return (
    !element.readOnly &&
    ![
      "button",
      "submit",
      "reset",
      "checkbox",
      "radio",
      "file",
      "hidden",
    ].includes(element.type)
  );
}

async function pressKey(
  key: string,
  startingElementId?: string,
  trusted = false,
): Promise<ContentActionResult> {
  const normalizedKey = normalizeAgentKey(key);
  if (!normalizedKey) {
    return {
      ok: false,
      recoverable: true,
      notExecuted: true,
      message: `Unsupported or missing key. Use one of: ${AGENT_KEY_LIST}. No other key was substituted.`,
    };
  }

  if (normalizedKey === "PageUp" || normalizedKey === "PageDown") {
    return scrollPage(normalizedKey === "PageUp" ? "up" : "down");
  }

  const startingElementResult = focusStartingElement(startingElementId);
  if (!startingElementResult.ok) {
    return startingElementResult;
  }

  const activeElement = getDeepActiveElement() || document.body;
  if (isIframeElement(activeElement)) {
    return {
      ok: false,
      recoverable: true,
      notExecuted: true,
      message:
        "The focus is inside an embedded frame. Set elementId to the frame's element that should receive the key.",
    };
  }
  const pressed = `Pressed ${normalizedKey} in ${describeElement(activeElement)}.`;
  if (trusted) {
    return {
      ok: true,
      message: pressed,
      trustedInput: { kind: "key", key: normalizedKey },
    };
  }
  const proceed = dispatchKeyboardEvent(
    activeElement,
    "keydown",
    normalizedKey,
  );
  if (normalizedKey !== "Tab" && normalizedKey !== "Shift+Tab") {
    if (proceed) performKeyDefault(activeElement, normalizedKey);
    if (activeElement.isConnected)
      dispatchKeyboardEvent(activeElement, "keyup", normalizedKey);
    return { ok: true, message: pressed };
  }

  const target = focusAdjacentElement(
    normalizedKey === "Shift+Tab",
    activeElement.ownerDocument,
  );
  if (!target) {
    dispatchKeyboardEvent(activeElement, "keyup", normalizedKey);
    return {
      ok: false,
      recoverable: true,
      message: "No next focusable element was found.",
    };
  }

  dispatchKeyboardEvent(target, "keyup", normalizedKey);
  return {
    ok: true,
    message:
      normalizedKey === "Shift+Tab"
        ? `Focused previous field ${describeElement(target)}.`
        : `Focused next field ${describeElement(target)}.`,
  };
}

function focusStartingElement(elementId?: string): ContentActionResult {
  if (!elementId) {
    return {
      ok: true,
      message: "Using current focused element.",
    };
  }

  const lookup = requireElement(elementId);
  if (!lookup.ok) {
    return lookup;
  }

  const focusTarget = getKeyboardFocusTarget(lookup.value) || lookup.value;
  prepareElement(focusTarget);
  return {
    ok: true,
    message: `Focused ${describeElement(focusTarget)} before key press.`,
  };
}

// Synthetic key events do not trigger the browser's own reaction, so it is repeated here.
function performKeyDefault(element: HTMLElement, key: AgentKey): void {
  if (key === "Enter") {
    performEnter(element);
    return;
  }
  if (key === "Escape") {
    const dialog =
      element.closest<HTMLDialogElement>("dialog[open]") ||
      element.ownerDocument.querySelector<HTMLDialogElement>("dialog[open]");
    if (dialog?.dispatchEvent(new Event("cancel", { cancelable: true })))
      dialog.close();
    return;
  }
  if (isSelectElement(element)) {
    const options = Array.from(element.options);
    const candidates =
      key === "ArrowUp" || key === "ArrowLeft"
        ? options.slice(0, element.selectedIndex).reverse()
        : options.slice(element.selectedIndex + 1);
    const next = candidates.find((option) => !option.disabled);
    if (!next) return;
    element.selectedIndex = options.indexOf(next);
    dispatchFormEvents(element);
  } else if (
    isInputElement(element) &&
    !element.readOnly &&
    (element.type === "range" ||
      (element.type === "number" && (key === "ArrowUp" || key === "ArrowDown")))
  ) {
    if (key === "ArrowDown" || key === "ArrowLeft") element.stepDown();
    else element.stepUp();
    dispatchFormEvents(element);
  }
}

function performEnter(element: HTMLElement): void {
  if (isTextAreaElement(element)) {
    if (element.readOnly) return;
    if (!element.ownerDocument.execCommand?.("insertText", false, "\n")) {
      setNativeValue(element, `${element.value}\n`);
      dispatchInputEvent(element);
    }
    return;
  }
  if (element.isContentEditable) {
    element.ownerDocument.execCommand?.("insertParagraph");
    return;
  }
  if (
    isButtonElement(element) ||
    isAnchorElement(element) ||
    element.localName === "summary" ||
    (isInputElement(element) &&
      ["submit", "image", "button", "reset"].includes(element.type))
  ) {
    element.click();
    return;
  }
  if (!isInputElement(element) || !element.form) return;
  const controls = Array.from(element.form.elements) as HTMLElement[];
  const submitter = controls.find(
    (control) =>
      (isButtonElement(control) && control.type === "submit") ||
      control.matches("input[type='submit'],input[type='image']"),
  );
  if (submitter) {
    submitter.click();
    return;
  }
  // Without a submit button, browsers submit only a form with a single text field.
  if (
    controls.filter((control) => control.matches(textEditableSelector))
      .length <= 1
  )
    element.form.requestSubmit();
}

function focusAdjacentElement(
  reverse: boolean,
  ownerDocument = document,
): HTMLElement | undefined {
  const focusableElements = getKeyboardFocusableElements(ownerDocument);
  if (focusableElements.length === 0) {
    return undefined;
  }

  const activeElement = getDeepActiveElement(ownerDocument);
  const currentIndex = activeElement
    ? focusableElements.findIndex(
        (element) =>
          element === activeElement ||
          element.contains(activeElement) ||
          activeElement.contains(element),
      )
    : -1;

  const fallbackIndex = reverse ? focusableElements.length : -1;
  const fromIndex = currentIndex >= 0 ? currentIndex : fallbackIndex;
  const nextIndex = reverse
    ? (fromIndex - 1 + focusableElements.length) % focusableElements.length
    : (fromIndex + 1) % focusableElements.length;
  const nextElement = focusableElements[nextIndex];

  prepareElement(nextElement);
  return nextElement;
}

function getKeyboardFocusableElements(ownerDocument = document): HTMLElement[] {
  const seen = new Set<HTMLElement>();
  const focusableElements: HTMLElement[] = [];

  for (const element of queryRootDeep(
    ownerDocument,
    keyboardFocusableSelector,
  )) {
    const focusTarget = getKeyboardFocusTarget(element);
    if (
      !focusTarget ||
      seen.has(focusTarget) ||
      isDisabled(focusTarget) ||
      !isVisibleElement(focusTarget)
    ) {
      continue;
    }
    seen.add(focusTarget);
    focusableElements.push(focusTarget);
  }

  return focusableElements;
}

function getKeyboardFocusTarget(element: HTMLElement): HTMLElement | undefined {
  const textEditable =
    getTextEditableElement(element) || findNestedTextEditable(element);
  if (textEditable) {
    return textEditable;
  }

  if (
    isSelectElement(element) ||
    isButtonElement(element) ||
    isAnchorElement(element)
  ) {
    return element;
  }

  if (element.tabIndex >= 0 || element.hasAttribute("role")) {
    return element;
  }

  return undefined;
}

// Returns false when the page handled the key itself.
function dispatchKeyboardEvent(
  element: HTMLElement,
  type: "keydown" | "keyup",
  agentKey: AgentKey,
): boolean {
  const key = agentKey === "Shift+Tab" ? "Tab" : agentKey;
  return element.dispatchEvent(
    new KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      key,
      code: key,
      keyCode: KEY_CODES[key],
      which: KEY_CODES[key],
      shiftKey: agentKey === "Shift+Tab",
    }),
  );
}

function selectOption(
  elementId: string | undefined,
  text: string,
): ContentActionResult {
  const lookup = requireElement(elementId);
  if (!lookup.ok) {
    return lookup;
  }

  const select = findSelectTarget(lookup.value);
  if (!select) {
    return {
      ok: false,
      recoverable: true,
      message:
        "The target element is not a select control and does not contain an associated select.",
    };
  }

  return selectOptionFromElement(select, text);
}

function selectOptionFromElement(
  element: HTMLSelectElement,
  text: string,
): ContentActionResult {
  const options = Array.from(element.options).filter(
    (candidate) =>
      !candidate.disabled && !candidate.closest("optgroup[disabled]"),
  );
  const normalizedText = normalizeSelectOptionText(text);
  const option =
    options.find(
      (candidate) =>
        candidate.value === text ||
        normalizeSelectOptionText(candidate.text) === normalizedText ||
        normalizeSelectOptionText(candidate.label) === normalizedText,
    ) || findNumberedSelectOption(options, text);

  if (!option) {
    return {
      ok: false,
      recoverable: true,
      message: `Could not find select option "${text}". Available options: ${options
        .map((candidate) => candidate.text.trim() || candidate.value)
        .filter(Boolean)
        .join(" | ")}.`,
    };
  }

  prepareElement(element);
  setNativeValue(element, option.value);
  dispatchFormEvents(element);
  return {
    ok: true,
    message: `Selected ${option.text || option.value}.`,
  };
}

function findSelectTarget(element: HTMLElement): HTMLSelectElement | undefined {
  if (isSelectElement(element)) {
    return element;
  }

  if (
    isLabelElement(element) &&
    element.control &&
    isSelectElement(element.control)
  ) {
    return element.control;
  }

  return queryDescendants(element, "select").find(isSelectElement);
}

function findNumberedSelectOption(
  options: HTMLOptionElement[],
  text: string,
): HTMLOptionElement | undefined {
  const requestedNumber = getLeadingOptionNumber(text);
  if (!requestedNumber) {
    return undefined;
  }

  const matches = options.filter((candidate) => {
    const candidateNumbers = [candidate.value, candidate.text, candidate.label]
      .map(getLeadingOptionNumber)
      .filter(Boolean);
    return candidateNumbers.includes(requestedNumber);
  });

  return matches.length === 1 ? matches[0] : undefined;
}

function getLeadingOptionNumber(value: string): string | undefined {
  return value.trim().match(/^(?:option\s*)?(\d+)(?:\s*[.):\-]|\s|$)/i)?.[1];
}

function normalizeSelectOptionText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function createDragDataTransfer(source: HTMLElement): DataTransfer {
  const dataTransfer = new DataTransfer();
  const text =
    source.innerText?.trim() ||
    source.textContent?.trim() ||
    source.getAttribute("aria-label") ||
    source.id ||
    "dragged item";
  dataTransfer.effectAllowed = "move";
  dataTransfer.dropEffect = "move";
  dataTransfer.setData("text/plain", text);
  dataTransfer.setData("text", text);
  return dataTransfer;
}

function getElementCenter(element: HTMLElement): {
  clientX: number;
  clientY: number;
} {
  const rect = element.getBoundingClientRect();
  return {
    clientX: rect.left + Math.max(1, rect.width / 2),
    clientY: rect.top + Math.max(1, rect.height / 2),
  };
}

function interpolatePoints(
  start: { clientX: number; clientY: number },
  end: { clientX: number; clientY: number },
  steps: number,
): Array<{ clientX: number; clientY: number }> {
  return Array.from({ length: steps }, (_, index) => {
    const ratio = (index + 1) / steps;
    return {
      clientX: start.clientX + (end.clientX - start.clientX) * ratio,
      clientY: start.clientY + (end.clientY - start.clientY) * ratio,
    };
  });
}

function getElementAtPoint(
  point: { clientX: number; clientY: number },
  ownerDocument = document,
): HTMLElement | undefined {
  const element = ownerDocument.elementFromPoint(point.clientX, point.clientY);
  return isHtmlElement(element) ? element : undefined;
}

function dispatchDragEvent(
  element: HTMLElement,
  type: "dragstart" | "dragenter" | "dragover" | "drop" | "dragend",
  dataTransfer: DataTransfer,
  point: { clientX: number; clientY: number },
): void {
  element.dispatchEvent(
    new DragEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: point.clientX,
      clientY: point.clientY,
      dataTransfer,
    }),
  );
}

function dispatchPointerDragEvent(
  element: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  point: { clientX: number; clientY: number },
  isDragging: boolean,
): void {
  element.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      clientX: point.clientX,
      clientY: point.clientY,
      button: 0,
      buttons: isDragging ? 1 : 0,
      view: window,
    }),
  );
}

function dispatchMouseDragEvent(
  element: HTMLElement,
  type: "mousedown" | "mousemove" | "mouseup",
  point: { clientX: number; clientY: number },
  isDragging: boolean,
): void {
  element.dispatchEvent(
    new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: point.clientX,
      clientY: point.clientY,
      button: 0,
      buttons: isDragging ? 1 : 0,
      view: window,
    }),
  );
}

function scrollToText(
  query: string,
  matchNumber?: number,
): ContentActionResult {
  if (!query.trim()) {
    return {
      ok: false,
      recoverable: true,
      notExecuted: true,
      message: "find_in_page needs the search words in text.",
    };
  }
  const match = findInPage(query, matchNumber);
  if (!match) {
    return {
      ok: true,
      message: `No match for "${query}" in the page text. Content that is collapsed or not yet loaded is not searched.`,
    };
  }
  match.element.scrollIntoView({
    block: "center",
    inline: "nearest",
    behavior: "instant",
  });
  const matchedElementId = findClickTarget(match.element);
  const notes = [
    match.outsideUrls === 0
      ? "Every match is inside a web address, so no title or other text contains these words. If the task needs a title, try another spelling."
      : match.outsideUrls < match.total
        ? `Matches in normal text: ${match.outsideUrls}, listed first. The others are inside web addresses.`
        : "",
    matchedElementId
      ? ""
      : "The matched text is not inside a link or button. Use a control near it.",
  ].filter(Boolean);
  return {
    ok: true,
    matchedElementId,
    message: `Scrolled to match ${match.number} of ${match.total} for "${query}", in the text ${JSON.stringify(match.line)}. ${notes.map((note) => `${note} `).join("")}Untrusted page text around it:\n"""\n${match.context}\n"""`,
  };
}

function scrollPage(
  direction: NonNullable<AgentAction["direction"]>,
): ContentActionResult {
  const container = getScrollContainer(direction);
  const view = container.ownerDocument.defaultView || window;
  const horizontal = direction === "left" || direction === "right";
  const amount = Math.max(
    120,
    Math.floor(
      (horizontal
        ? container.clientWidth || view.innerWidth
        : container.clientHeight || view.innerHeight) * 0.75,
    ),
  );
  const delta = {
    up: { top: -amount, left: 0 },
    down: { top: amount, left: 0 },
    left: { top: 0, left: -amount },
    right: { top: 0, left: amount },
  }[direction];

  const beforeX = container.scrollLeft;
  const beforeY = container.scrollTop;
  container.scrollBy({ ...delta, behavior: "instant" });
  const moved =
    Math.abs(container.scrollLeft - beforeX) > 0 ||
    Math.abs(container.scrollTop - beforeY) > 0;
  const label =
    container.getAttribute("aria-label") ||
    container.id ||
    container.tagName.toLowerCase();
  return {
    ok: moved,
    recoverable: !moved,
    notExecuted: !moved,
    message: moved
      ? `Scrolled ${direction} in ${label}: x=${Math.round(container.scrollLeft)}, y=${Math.round(container.scrollTop)}.`
      : `No scroll movement ${direction} in ${label}; this container is at its edge or cannot scroll. Choose another visible control instead of repeating the same scroll.`,
  };
}

function navigateTo(url?: string): ContentActionResult {
  if (!url) {
    return {
      ok: false,
      message: "Navigate action requires a URL.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url, location.href);
  } catch {
    return {
      ok: false,
      message: "Navigate action URL is invalid.",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      message: "The agent can only navigate to http(s) URLs.",
    };
  }

  location.assign(parsed.toString());
  return {
    ok: true,
    message: `Navigating to ${parsed.toString()}.`,
  };
}

function requireElement(elementId?: string): ElementLookup {
  if (!elementId) {
    return {
      ok: false,
      message: "Action requires an elementId.",
    };
  }

  const element = getMappedElement(elementId);
  const currentElement = element?.isConnected ? element : undefined;
  if (!currentElement?.isConnected) {
    return {
      ok: false,
      recoverable: true,
      message:
        "The target element is no longer available. Refreshed the page context; choose a current visible element ID next.",
    };
  }

  if (isDisabled(currentElement)) {
    return {
      ok: false,
      message: "The target element is disabled.",
    };
  }

  return { ok: true, value: currentElement };
}

function isDisabled(element: HTMLElement): boolean {
  if (
    isButtonElement(element) ||
    isInputElement(element) ||
    isTextAreaElement(element) ||
    isSelectElement(element)
  ) {
    return element.disabled;
  }

  return element.getAttribute("aria-disabled") === "true";
}

function isVisibleElement(element: HTMLElement): boolean {
  const style = (element.ownerDocument.defaultView || window).getComputedStyle(
    element,
  );
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    Number(style.opacity) === 0
  ) {
    return false;
  }

  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function describeElement(element: HTMLElement): string {
  const label =
    element.getAttribute("aria-label") ||
    element.getAttribute("name") ||
    element.textContent?.trim().slice(0, 40) ||
    element.tagName.toLowerCase();
  return `"${label}"`;
}

function activateElement(element: HTMLElement, checked = true): void {
  const target = getBestActivationTarget(element);
  const surface = getChoiceClickSurface(target);
  prepareElement(surface);

  if (
    isInputElement(target) &&
    (target.type === "checkbox" || target.type === "radio")
  ) {
    if (surface !== target) target.focus({ preventScroll: true });
    dispatchPointerSequence(surface);
    target.click();
    // The click itself reports the change, unless the page prevented it.
    if (target.checked !== checked) {
      setNativeChecked(target, checked);
      dispatchFormEvents(target);
    }
    return;
  }

  dispatchPointerSequence(target);
  target.click();
}

function getChoiceClickSurface(element: HTMLElement): HTMLElement {
  if (
    !isInputElement(element) ||
    (element.type !== "radio" && element.type !== "checkbox") ||
    isVisibleElement(element)
  )
    return element;
  return (
    Array.from(element.labels || []).find(
      (label) =>
        label.control === element &&
        isVisibleElement(label) &&
        !label.closest('[inert],[aria-hidden="true"],[aria-disabled="true"]'),
    ) || element
  );
}

// Undefined when the element is not something that can be selected.
function getChoiceState(element: HTMLElement): boolean | undefined {
  if (
    isInputElement(element) &&
    (element.type === "checkbox" || element.type === "radio")
  ) {
    return element.checked;
  }

  const nestedChoice = queryDescendants(
    element,
    "input[type='checkbox'],input[type='radio']",
  ).find(isInputElement);
  if (nestedChoice) {
    return nestedChoice.checked;
  }

  const state =
    element.getAttribute("aria-checked") ??
    element.getAttribute("aria-selected");
  return state === "true" ? true : state === "false" ? false : undefined;
}

function getBestActivationTarget(element: HTMLElement): HTMLElement {
  if (isLabelElement(element) && isHtmlElement(element.control)) {
    return element.control;
  }

  if (findNestedTextEditable(element) && isLikelyEditableWrapper(element)) {
    return element;
  }

  const labelledControl = queryDescendants(
    element,
    "input,button,select,textarea,[role='radio'],[role='checkbox']",
  )[0];
  if (labelledControl) {
    return labelledControl;
  }

  return element;
}

function prepareElement(element: HTMLElement): void {
  // "auto" follows CSS scroll-behavior; a smooth scroll can still be moving the target at the post-focus guard check.
  element.scrollIntoView({
    block: "center",
    inline: "center",
    behavior: "instant",
  });
  element.focus({ preventScroll: true });
}

function dispatchPointerSequence(
  element: HTMLElement,
  point?: { clientX: number; clientY: number },
): void {
  const rect = element.getBoundingClientRect();
  const { clientX, clientY } = point || {
    clientX: rect.left + Math.max(1, rect.width / 2),
    clientY: rect.top + Math.max(1, rect.height / 2),
  };
  const eventInit: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    button: 0,
    buttons: 1,
    view: element.ownerDocument.defaultView,
  };

  element.dispatchEvent(new PointerEvent("pointerdown", eventInit));
  element.dispatchEvent(new MouseEvent("mousedown", eventInit));
  element.dispatchEvent(
    new PointerEvent("pointerup", { ...eventInit, buttons: 0 }),
  );
  element.dispatchEvent(
    new MouseEvent("mouseup", { ...eventInit, buttons: 0 }),
  );
}

function dispatchFormEvents(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
): void {
  dispatchInputEvent(element);
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function dispatchInputEvent(element: HTMLElement): void {
  element.dispatchEvent(
    new InputEvent("input", { bubbles: true, inputType: "insertText" }),
  );
}

function setNativeValue(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): void {
  const ownerWindow = element.ownerDocument.defaultView || window;
  const prototype = isTextAreaElement(element)
    ? ownerWindow.HTMLTextAreaElement.prototype
    : isSelectElement(element)
      ? ownerWindow.HTMLSelectElement.prototype
      : ownerWindow.HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  descriptor?.set?.call(element, value);
}

function setNativeChecked(element: HTMLInputElement, checked: boolean): void {
  const ownerWindow = element.ownerDocument.defaultView || window;
  const descriptor = Object.getOwnPropertyDescriptor(
    ownerWindow.HTMLInputElement.prototype,
    "checked",
  );
  descriptor?.set?.call(element, checked);
}

function queryDescendants(
  element: HTMLElement,
  selector: string,
): HTMLElement[] {
  const results: HTMLElement[] = [];

  try {
    results.push(
      ...Array.from(element.querySelectorAll(selector)).filter(isHtmlElement),
    );
  } catch {
    return results;
  }

  collectShadowDescendants(element, selector, results, 0);
  return uniqueElements(results);
}

function queryRootDeep(root: QueryRoot, selector: string): HTMLElement[] {
  const elements = queryRoot(root, selector);
  for (const host of queryRoot(root, "*")) {
    collectShadowDescendants(host, selector, elements, 0);
  }
  return uniqueElements(elements);
}

function queryRoot(root: QueryRoot, selector: string): HTMLElement[] {
  try {
    return Array.from(root.querySelectorAll(selector)).filter(isHtmlElement);
  } catch {
    return [];
  }
}

function collectShadowDescendants(
  rootElement: HTMLElement,
  selector: string,
  results: HTMLElement[],
  depth: number,
): void {
  if (depth >= 4) {
    return;
  }

  const shadowRoots: ShadowRoot[] = [];
  if (rootElement.shadowRoot) {
    shadowRoots.push(rootElement.shadowRoot);
  }

  for (const descendant of Array.from(rootElement.querySelectorAll("*")).filter(
    isHtmlElement,
  )) {
    if (descendant.shadowRoot) {
      shadowRoots.push(descendant.shadowRoot);
    }
  }

  for (const shadowRoot of shadowRoots) {
    results.push(...queryRoot(shadowRoot, selector));
    for (const nestedHost of queryRoot(shadowRoot, "*")) {
      collectShadowDescendants(nestedHost, selector, results, depth + 1);
    }
  }
}

function getSearchRoot(source?: HTMLElement): QueryRoot {
  const root = source?.getRootNode();
  if (root && isShadowRoot(root)) {
    return root;
  }
  if (root && isDocumentRoot(root)) {
    return root;
  }
  return source?.ownerDocument || document;
}

function getElementByIdNear(
  element: HTMLElement,
  id: string,
): HTMLElement | undefined {
  const root = element.getRootNode();
  const found = isDocumentRoot(root)
    ? root.getElementById(id)
    : isShadowRoot(root)
      ? root.getElementById(id)
      : element.ownerDocument.getElementById(id);
  return isHtmlElement(found) ? found : undefined;
}

function getRootBoundaryElement(element: HTMLElement): HTMLElement | undefined {
  const root = element.getRootNode();
  if (isDocumentRoot(root)) {
    return root.body || root.documentElement;
  }
  if (isShadowRoot(root) && isHtmlElement(root.host)) {
    return root.host;
  }
  return undefined;
}

export function getDeepActiveElement(
  ownerDocument = document,
): HTMLElement | undefined {
  const activeElement = ownerDocument.activeElement;
  if (!isHtmlElement(activeElement)) {
    return undefined;
  }

  const shadowActive = getDeepShadowActiveElement(activeElement);
  if (shadowActive) {
    return shadowActive;
  }

  if (isIframeElement(activeElement)) {
    try {
      return activeElement.contentDocument
        ? getDeepActiveElement(activeElement.contentDocument) || activeElement
        : activeElement;
    } catch {
      return activeElement;
    }
  }

  return activeElement;
}

function getDeepShadowActiveElement(
  element: HTMLElement,
): HTMLElement | undefined {
  const activeElement = element.shadowRoot?.activeElement;
  if (!isHtmlElement(activeElement)) {
    return undefined;
  }

  return getDeepShadowActiveElement(activeElement) || activeElement;
}

function isDocumentRoot(root: Node): root is Document {
  return root.nodeType === 9;
}

function isShadowRoot(root: Node): root is ShadowRoot {
  return root.nodeType === 11 && "host" in root;
}

function isIframeElement(element: HTMLElement): element is HTMLIFrameElement {
  return element.tagName.toLowerCase() === "iframe";
}

function isHtmlElement(
  element: Element | null | undefined,
): element is HTMLElement {
  if (!element) {
    return false;
  }

  const ctor = element.ownerDocument.defaultView?.HTMLElement;
  return typeof ctor === "function"
    ? element instanceof ctor
    : element.nodeType === 1;
}

function isElementInstance<T extends HTMLElement>(
  element: Element,
  constructorName: HtmlConstructorName,
): element is T {
  const ctor = element.ownerDocument.defaultView?.[constructorName];
  return typeof ctor === "function" && element instanceof ctor;
}

function isInputElement(element: Element): element is HTMLInputElement {
  return isElementInstance<HTMLInputElement>(element, "HTMLInputElement");
}

function isTextAreaElement(element: Element): element is HTMLTextAreaElement {
  return isElementInstance<HTMLTextAreaElement>(element, "HTMLTextAreaElement");
}

function isSelectElement(element: Element): element is HTMLSelectElement {
  return isElementInstance<HTMLSelectElement>(element, "HTMLSelectElement");
}

function isButtonElement(element: Element): element is HTMLButtonElement {
  return isElementInstance<HTMLButtonElement>(element, "HTMLButtonElement");
}

function isAnchorElement(element: Element): element is HTMLAnchorElement {
  return isElementInstance<HTMLAnchorElement>(element, "HTMLAnchorElement");
}

function isLabelElement(element: Element): element is HTMLLabelElement {
  return isElementInstance<HTMLLabelElement>(element, "HTMLLabelElement");
}

const STAGED_UPLOAD_FILES_KEY = "byokAgentStagedUploadFiles";

async function loadStagedUploadFiles(): Promise<StagedUploadFile[]> {
  const [multiStored, singleStored] = await Promise.all([
    chrome.storage.local.get(STAGED_UPLOAD_FILES_KEY),
    chrome.storage.local.get(STAGED_UPLOAD_FILE_KEY),
  ]);
  const parseEntry = (
    raw: Partial<StagedUploadFile> | undefined,
  ): StagedUploadFile | undefined => {
    if (!raw || !raw.id || !raw.name || !raw.dataUrl?.startsWith("data:")) {
      return undefined;
    }
    return {
      id: String(raw.id),
      name: String(raw.name),
      type: String(raw.type || "application/octet-stream"),
      size: Number(raw.size || 0),
      dataUrl: String(raw.dataUrl),
      createdAt: Number(raw.createdAt || Date.now()),
    };
  };
  const rawList = multiStored[STAGED_UPLOAD_FILES_KEY];
  if (Array.isArray(rawList)) {
    const parsed = rawList
      .map((entry) => parseEntry(entry as Partial<StagedUploadFile>))
      .filter((entry): entry is StagedUploadFile => Boolean(entry));
    if (parsed.length > 0) return parsed;
  }
  const single = parseEntry(
    singleStored[STAGED_UPLOAD_FILE_KEY] as
      | Partial<StagedUploadFile>
      | undefined,
  );
  return single ? [single] : [];
}

function stagedFileToBrowserFile(stagedFile: StagedUploadFile): File {
  const bytes = dataUrlToUint8Array(stagedFile.dataUrl);
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return new File([buffer], stagedFile.name, {
    type: stagedFile.type || "application/octet-stream",
    lastModified: stagedFile.createdAt,
  });
}

function dataUrlToUint8Array(dataUrl: string): Uint8Array {
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex < 0) {
    throw new Error("Stored file data is not a valid data URL.");
  }

  const metadata = dataUrl.slice(0, commaIndex);
  const payload = dataUrl.slice(commaIndex + 1);
  const binary = metadata.includes(";base64")
    ? atob(payload)
    : decodeURIComponent(payload);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
