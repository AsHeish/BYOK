import { executeAction, getDeepActiveElement, getPointTarget } from "./actions";
import { getMappedElement, getFormStateFingerprint, getElementFingerprint, checkWaitCondition, observePage } from "./domMap";
import { readFullPageDocument } from "./pageReader";
import { readSettlementSignals } from "./settlement";
import type {
  BackgroundToContentMessage,
  ContentActionResult,
} from "../shared/types";

declare global {
  interface Window {
    __BYOK_AGENT_CONTENT_LOADED__?: boolean;
  }
}

if (!window.__BYOK_AGENT_CONTENT_LOADED__) {
  window.__BYOK_AGENT_CONTENT_LOADED__ = true;

  chrome.runtime.onMessage.addListener(
    (message: BackgroundToContentMessage, _sender, sendResponse) => {
      void handleMessage(message)
        .then(sendResponse)
        .catch((error: unknown) => {
          sendResponse({
            ok: false,
            message: error instanceof Error ? error.message : String(error),
          } satisfies ContentActionResult);
        });

      return true;
    },
  );
}

// Compares tag names, because elements in embedded frames have their own HTML classes.
function isFormControl(element: Element | null | undefined): element is HTMLInputElement | HTMLButtonElement {
  return !!element?.matches("input,button");
}

function isFormField(element: Element): element is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  return element.matches("input,textarea,select");
}

function getWrittenText(element: Element | null | undefined): string | undefined {
  if (!element) return undefined;
  const field = isFormField(element) && !element.matches("select,[type=checkbox],[type=radio],[type=button],[type=submit]")
    ? element : undefined;
  const editor = field ? undefined : element.closest("[contenteditable]:not([contenteditable=false])");
  const text = (field ? field.value : editor?.textContent || "").trim();
  if (!text) return undefined;
  const name = (field || editor)?.getAttribute("aria-label") || field?.name || "Text";
  return `${name}: ${field?.type === "password" ? "[hidden]" : text.slice(0, 500)}`;
}

function highlightElement(element: HTMLElement) {
  element.animate?.([
    { outline: "3px solid #ffcf27", outlineOffset: "3px", backgroundColor: "#ffe16e66" },
    { outline: "3px solid transparent", outlineOffset: "6px" }
  ], 950);
}

async function handleMessage(message: BackgroundToContentMessage) {
  if (message.type === "CONTENT_HIGHLIGHT") {
    const target = getMappedElement(message.elementId);
    if (target?.isConnected && getElementFingerprint(target) === message.fingerprint) highlightElement(target);
    return { ok: true };
  }

  if (message.type === "CONTENT_OBSERVE") {
    return observePage(message.observationTokenLimit);
  }

  if (message.type === "CONTENT_EXECUTE") {
    const { action } = message;
    const ids = [
      action.elementId, action.targetElementId, ...(action.elementIds || []),
      ...(action.dragPairs || []).flatMap(pair => [pair.elementId, pair.targetElementId])
    ].filter((id): id is string => !!id);
    const targets = ids.map(getMappedElement).filter((el): el is HTMLElement => !!el);
    if (message.highlight) {
      for (const element of targets) {
        highlightElement(element);
      }
    }
    if (message.askBeforeSending) {
      const enter = action.type === "press_key" && action.key === "Enter";
      const controls = enter ? [targets[0] || getDeepActiveElement()] :
        action.type === "click_at" ? [getPointTarget(action)?.element] :
        action.type === "click" || action.type === "multi_click" ? targets : [];
      for (const element of controls) {
        const control = element?.closest("button,input,[role=button]") || element;
        const label = control?.getAttribute("aria-label") || control?.textContent?.trim() ||
          (isFormControl(control) ? control.value : "");
        const submit = isFormControl(control) && ["submit", "image"].includes(control.type);
        const form = element?.closest("form") || (isFormControl(control) ? control.form : null);
        // Enter also sends messages in chat boxes, which often have no form.
        const written = enter && !form ? getWrittenText(element) : undefined;
        if (!(form && (enter || submit)) && !written && !/^(send|submit|publish|post|place order|pay|confirm purchase)\b/i.test(label)) continue;
        const fingerprint = getFormStateFingerprint();
        const identity = element && getElementFingerprint(element as HTMLElement);
        const fields = Array.from(form?.elements || []).flatMap(field => {
          if (!isFormField(field) ||
              field.disabled || ["hidden", "submit", "reset", "button", "image"].includes(field.type) ||
              (["radio", "checkbox"].includes(field.type) && !(field as HTMLInputElement).checked)) return [];
          const value = field.type === "password" ? "[hidden]" : field.value;
          return [`${field.labels?.[0]?.textContent?.trim() || field.name || field.type}: ${value.slice(0, 500)}`];
        });
        if (written) fields.push(written);
        const allowed = await chrome.runtime.sendMessage({
          type: "FORM_REVIEW", origin: location.origin, label: enter ? "Press Enter" : label || "Submit", fields
        }).catch(() => false);
        if (allowed !== true || !element?.isConnected || identity !== getElementFingerprint(element as HTMLElement) ||
            fingerprint !== getFormStateFingerprint()) {
          return allowed === true
            ? { ok: false, recoverable: true, notExecuted: true, message: "The form changed during the review, so it was not sent. Observe the page, then try again." }
            : { ok: false, notExecuted: true, message: "Sending cancelled." };
        }
      }
    }
    return executeAction(message.action, message.trackResponse, message.trusted);
  }

  if (message.type === "CONTENT_READ_PAGE") {
    return readFullPageDocument();
  }

  if (message.type === "CONTENT_GET_SELECTION") {
    const selection = window.getSelection()?.toString().trim() || "";
    return {
      text: selection.slice(0, 6_000),
      url: location.href,
      title: document.title || "",
    };
  }

  if (message.type === "CONTENT_CHECK_WAIT") {
    const { settlingAfter } = message.request;
    return {
      ...checkWaitCondition(message.request),
      settlement: settlingAfter && readSettlementSignals(settlingAfter),
    };
  }

  return {
    ok: false,
    message: "Unsupported content script message.",
  } satisfies ContentActionResult;
}
