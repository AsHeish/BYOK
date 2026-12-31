import {
  buildAgentMessages,
  type PromptFindingInfo,
  type PromptScreenshotInfo,
  type PromptTabInfo,
} from "./prompts";
import {
  getActiveTab,
  notifySidePanel as sendToSidePanels,
  sendTabMessage,
  sleep,
  holdPageTimeouts,
  tryInjectContentScript,
} from "./chromeAsync";
import {
  formatModelErrorDetails,
  ModelClientError,
  ModelRequestCancelledError,
  requestAgentStep,
  requestFieldText,
  requestStreamingText,
  sanitizeMessagesForLogging,
  setModelRequestTransport,
  testModelConnection,
  type ChatMessage,
  type ModelHttpRequest,
  type ModelHttpResponse,
  type ModelRequestNotice,
} from "./modelClient";
import {
  addEmbeddedFrames,
  addFrameDocuments,
  listEmbeddedFrames,
} from "./frames";
import { createLoopGuard } from "./loopGuard";
import { describePageChange } from "./pageChange";
import {
  attachTrustedInput,
  detachTrustedInput,
  registerTrustedInput,
  sendTrustedInput,
} from "./trustedInput";
import {
  getActionFrameId,
  parseElementId,
  toFrameElementId,
  toFrameLocalAction,
} from "../shared/frames";
import {
  registerModelTransportBroker,
  requestModelThroughSidePanel,
} from "./modelTransport";
import { addJevUsage } from "./jevNavigation";
import { JevDecisionError, testJevConnection } from "./jevClient";
import {
  jevFieldContext,
  progressKey,
  requestJevAction,
  semanticPageKey,
  type JevActionDecision,
  type JevHistoryEntry,
} from "./jevActions";
import { guardObservedAction, validateAgentAction } from "./safety";
import { extractPdfText } from "./pdfText";
import { captureAndResizeVisibleTab, isVisibleOwnedTab } from "./screenshot";
import {
  createRequirements as buildRunRequirements,
  getCompletionLedgerIssues as inspectCompletionLedger,
  updateRequirements as updateRunRequirements,
} from "./runLedger";
import { describeStep } from "../shared/stepText";
import {
  advanceDomStability,
  NAVIGATION_SETTLEMENT_OPTIONS,
  isPageTimeout,
  needsAutomaticDomSettlement,
  waitForDomSettlement,
  type DomSettlementSample,
} from "./wait";
import { getTabIdsForGrouping } from "./tabGrouping";
import {
  startParallelWorkerBatch,
  type ParallelWorkerBatchController,
  type ParallelWorkerOutcome,
} from "./parallelWorkers";
import {
  buildContextualChatInstruction,
  buildContinuationInstruction,
  getChatResponseTimeMs,
  getConsolePlanSummary,
  getDirectChatAnswer,
} from "./chatRouting";

import { dataUrlToUint8Array, formatFileSize } from "../shared/fileData";
import {
  DEFAULT_SETTINGS,
  hasRequiredCredentials,
  MAX_CHAT_MESSAGES,
  MAX_CHAT_THREADS,
  MAX_LOG_ENTRIES,
  MAX_TRACKED_TABS,
  normalizePositiveInteger,
  resolveRoleSettings,
} from "../shared/defaults";
import { createId } from "../shared/ids";
import {
  clearChatMessages,
  deriveThreadTitle,
  loadChatMessages,
  loadChatThreads,
  loadStagedUploadFile,
  loadStagedUploadFiles,
  markInterruptedRunReports,
  saveChatMessages,
  saveChatThreads,
  saveRunReport,
} from "../shared/storage";
import type {
  AgentAction,
  AgentChatAttachment,
  AgentChatMessage,
  AgentSettings,
  AgentLogEntry,
  AgentModelResponse,
  AgentRequirementProposal,
  AgentRequirementUpdate,
  AgentUsageSnapshot,
  BackgroundToSidePanelMessage,
  ChatSendOptions,
  ChatThread,
  ContentWaitCheckRequest,
  ContentWaitCheckResult,
  ContentActionResult,
  DomElementInfo,
  ExtractedPageData,
  FullPageDocument,
  ModelRetryStatus,
  ModelUsageEvent,
  OpenTabInfo,
  PageObservation,
  PageSelectionInfo,
  ParallelWorkerStatus,
  RunFinding,
  RunReport,
  RunRequirement,
  RunRequirementItem,
  RunStatus,
  SettlingAfter,
  SidePanelToBackgroundMessage,
  StagedUploadFile,
  WindowScoped,
} from "../shared/types";

type ContextPrompt = {
  prompt: string;
  selection?: PageSelectionInfo;
  autoSend?: boolean;
};

interface RunningSession {
  taskId: string;
  settings: AgentSettings;
  instruction: string;
  activeTabId: number;
  activeTabAlias: string;
  windowId?: number;
  tabGroupId?: number;
  tabGroupQueue: Promise<void>;
  tabs: AgentTabState[];
  run: RunReport;
  pendingDocument?: FullPageDocument;
  pendingScreenshot?: PromptScreenshotInfo;
  visionDisabled?: boolean;
  consecutiveFailedSteps: number;
  refusedQuestions?: number;
  trustedInputUnavailable?: boolean;
  autoScreenshots: number;
  nextTabNumber: number;
  stopped: boolean;
  runPersistenceEnabled: boolean;
  abortSignal: AbortSignal;
  activeParallelBatch?: ParallelWorkerBatchController;
  parallelWorkers: ParallelWorkerStatus[];
}

interface ActionLoopResult {
  ok: boolean;
  message: string;
  shouldStop: boolean;
  recoverable?: boolean;
  completedActions: string[];
  failedAction?: string;
  lastObservation?: PageObservation;
}

type AgentTabOrigin = "seed" | "agent" | "popup";

interface AgentTabState {
  alias: string;
  tabId: number;
  windowId?: number;
  origin: AgentTabOrigin;
  title?: string;
  url?: string;
  active: boolean;
  createdAt: number;
  lastObservedAt?: number;
}

// A model that keeps asking in autonomous mode is stuck, so its question ends the run.
const MAX_REFUSED_QUESTIONS = 2;
// Jev has no step limit. These bounds hand a loop on a page that never stops changing to the LLM.
const MAX_JEV_WAITS = 20;
const MAX_JEV_SAME_ACTION = 15;

// Shared by every window. Each window has its own agent, so tasks in different windows do not affect each other.
const windowAgents = new Map<number | undefined, WindowAgent>();
let chatThreads: ChatThread[] = [];
let lastActiveThreadId = "thread-default";
let runReportWriteQueue: Promise<void> = Promise.resolve();
let chatMessageWriteQueue: Promise<void> = Promise.resolve();
const chatMessagesReady = loadChatThreads()
  .then(({ threads, activeThreadId }) => {
    chatThreads = threads;
    lastActiveThreadId = activeThreadId;
  })
  .catch(async (error: unknown) => {
    console.warn("Could not load chat threads.", error);
    const messages = await loadChatMessages().catch(() => []);
    addChatThread({ id: lastActiveThreadId, messages });
  });

const SIDE_PANEL_PATH = "sidepanel.html";
const MAX_PROGRESS_LINES_FOR_PROMPT = 30;
const MAX_ACTION_LOG_PREVIEW = 20;
const TAB_SETTLE_TIMEOUT_MS = 5000;
const MAX_SUMMARY_INPUT_CHARS = 30000;
const MAX_DOWNLOADS_FOR_PROMPT = 5;
const MAX_FINDINGS_FOR_PROMPT = 12;
const MAX_FINDING_CHARS_FOR_PROMPT = 700;
const DEFAULT_WAIT_TIMEOUT_MS = 8_000;
const MAX_WAIT_TIMEOUT_MS = 15_000;
const WAIT_POLL_INTERVAL_MS = 200;
const DOM_STABLE_SAMPLE_COUNT = 3;
const POST_WAIT_DELAY_MS = 450;
const STEPS_BEFORE_LEDGER_REMINDER = 6;
const TRUSTED_INPUT_DELAY_MS = 120;
const STUCK_STEPS_BEFORE_SCREENSHOT = 2;
const MAX_AUTO_SCREENSHOTS_PER_RUN = 3;
const MAX_COMPLETION_CHECK_ATTEMPTS = 2;
const REPEATED_ACTIONS_NOTE =
  "You have now asked for these actions three times or more while the page looked the same. They are not working. Choose a different control or approach, or use ask_user. Repeating them will end the task.";
const STUCK_SCREENSHOT_NOTE = `The last ${STUCK_STEPS_BEFORE_SCREENSHOT} steps failed, so a screenshot of what is on screen is attached. Use it to find what blocks progress, such as an overlay, dialog, clipped panel, or wrong section, before choosing the next action.`;
const AGENT_TAB_GROUP_TITLE = "AI Agent";
const AGENT_TAB_GROUP_COLOR: chrome.tabGroups.ColorEnum = "blue";

registerModelTransportBroker();
setModelRequestTransport(requestModelThroughSidePanel);
configureSidePanelSafely();
void markInterruptedRunReports().catch((error: unknown) => {
  console.warn("Could not mark interrupted run reports.", error);
});

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanelSafely();
  registerContextMenusSafely();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanelSafely();
  registerContextMenusSafely();
});

const CONTEXT_MENU_IDS = {
  ASK_SELECTION: "byok-ask-selection",
  SUMMARIZE_SELECTION: "byok-summarize-selection",
  EXPLAIN_SELECTION: "byok-explain-selection",
  ASK_LINK: "byok-ask-link",
  SUMMARIZE_PAGE: "byok-summarize-page",
} as const;

function registerContextMenusSafely(): void {
  if (!chrome.contextMenus?.create) return;
  try {
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      chrome.contextMenus.create({
        id: CONTEXT_MENU_IDS.ASK_SELECTION,
        title: "Ask BYOK Agent about selection",
        contexts: ["selection"],
      });
      chrome.contextMenus.create({
        id: CONTEXT_MENU_IDS.SUMMARIZE_SELECTION,
        title: "Summarize selection with BYOK Agent",
        contexts: ["selection"],
      });
      chrome.contextMenus.create({
        id: CONTEXT_MENU_IDS.EXPLAIN_SELECTION,
        title: "Explain selection with BYOK Agent",
        contexts: ["selection"],
      });
      chrome.contextMenus.create({
        id: CONTEXT_MENU_IDS.ASK_LINK,
        title: "Inspect link with BYOK Agent",
        contexts: ["link"],
      });
      chrome.contextMenus.create({
        id: CONTEXT_MENU_IDS.SUMMARIZE_PAGE,
        title: "Summarize this page with BYOK Agent",
        contexts: ["page"],
      });
    });
  } catch (error) {
    console.warn("Could not register context menus.", error);
  }
}

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    const selectionText = String(info.selectionText || "")
      .trim()
      .slice(0, 6_000);
    const pageUrl = String(info.pageUrl || tab?.url || "");
    const pageTitle = String(tab?.title || "");
    const selection: PageSelectionInfo | undefined = selectionText
      ? { text: selectionText, url: pageUrl, title: pageTitle }
      : undefined;

    let prompt = "";
    let autoSend = false;
    switch (info.menuItemId) {
      case CONTEXT_MENU_IDS.SUMMARIZE_SELECTION:
        prompt =
          "Summarize the selected text concisely with key bullet points.";
        autoSend = true;
        break;
      case CONTEXT_MENU_IDS.EXPLAIN_SELECTION:
        prompt = "Explain the selected text clearly in plain language.";
        autoSend = true;
        break;
      case CONTEXT_MENU_IDS.ASK_SELECTION:
        prompt = "";
        autoSend = false;
        break;
      case CONTEXT_MENU_IDS.ASK_LINK:
        prompt = info.linkUrl
          ? `Open and summarize this link: ${info.linkUrl}`
          : "Inspect the selected link.";
        autoSend = false;
        break;
      case CONTEXT_MENU_IDS.SUMMARIZE_PAGE:
        prompt = "Summarize the current page.";
        autoSend = true;
        break;
      default:
        return;
    }

    if (tab) {
      void openSidePanel(tab);
    } else {
      void openSidePanelInLastFocusedWindow();
    }
    getWindowAgent(tab?.windowId).offerContextPrompt({
      prompt,
      selection,
      autoSend,
    });
  });
}

chrome.action.onClicked.addListener((tab) => {
  void openSidePanel(tab);
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "open_side_panel") {
    void openSidePanelInLastFocusedWindow();
  }
});

chrome.runtime.onMessage.addListener(
  (
    message:
      | WindowScoped<SidePanelToBackgroundMessage>
      | { type: "FORM_REVIEW" },
    sender,
    sendResponse,
  ) => {
    if (message.type === "FORM_REVIEW") {
      if (sender.tab?.id !== undefined) holdPageTimeouts(sender.tab.id);
      return false;
    }
    void getWindowAgent(message.windowId)
      .handleRuntimeMessage(message)
      .then(sendResponse)
      .catch((error: unknown) => {
        sendResponse({ ok: false, error: getErrorMessage(error) });
      });
    return true;
  },
);

registerTrustedInput((windowId) =>
  windowAgents.get(windowId)?.disableTrustedInput(),
);

chrome.tabs.onCreated.addListener((tab) => {
  for (const agent of windowAgents.values()) agent.handleTabCreated(tab);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const agent of windowAgents.values()) agent.handleTabRemoved(tabId);
});

chrome.windows?.onRemoved.addListener((windowId) => {
  const agent = windowAgents.get(windowId);
  if (!agent) return;
  agent.stopForClosedWindow();
  windowAgents.delete(windowId);
});

if (chrome.downloads?.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    if (delta.state?.current === "complete") {
      void logCompletedDownload(delta.id);
    }
  });
}

function configureSidePanelSafely(): void {
  void configureSidePanel().catch((error: unknown) => {
    console.warn("Could not configure side panel.", error);
  });
}

async function configureSidePanel(): Promise<void> {
  if (!chrome.sidePanel) {
    return;
  }

  // MV3 side panels are browser-owned UI. We only register the extension page and
  // toolbar behavior; Chrome/Edge owns the panel host, position, and width.
  if (chrome.sidePanel.setOptions) {
    await chrome.sidePanel.setOptions({ path: SIDE_PANEL_PATH, enabled: true });
  }

  if (chrome.sidePanel.setPanelBehavior) {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  }
}

async function openSidePanel(tab: chrome.tabs.Tab): Promise<void> {
  if (!chrome.sidePanel?.open) {
    return;
  }

  if (typeof tab.windowId === "number") {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  }
}

async function openSidePanelInLastFocusedWindow(): Promise<void> {
  if (!chrome.sidePanel?.open) {
    return;
  }
  const window = await chrome.windows.getLastFocused();
  if (typeof window.id === "number") {
    await chrome.sidePanel.open({ windowId: window.id });
  }
}

function getWindowAgent(windowId: number | undefined): WindowAgent {
  let agent = windowAgents.get(windowId);
  if (!agent) {
    agent = createWindowAgent(windowId);
    windowAgents.set(windowId, agent);
  }
  return agent;
}

function addChatThread(initial: Partial<ChatThread> = {}): ChatThread {
  const now = Date.now();
  const messages = initial.messages || [];
  const thread: ChatThread = {
    id: createId("thread"),
    title: deriveThreadTitle(messages),
    createdAt: now,
    updatedAt: now,
    ...initial,
    messages,
  };
  chatThreads = [thread, ...chatThreads].slice(0, MAX_CHAT_THREADS);
  return thread;
}

// A second window starts with an empty chat instead of the one that is open in the first window.
function chooseInitialThread(): string {
  const isOpen = (threadId: string) =>
    [...windowAgents.values()].some((agent) => agent.hasThreadOpen(threadId));
  if (
    !isOpen(lastActiveThreadId) &&
    chatThreads.some((thread) => thread.id === lastActiveThreadId)
  ) {
    return lastActiveThreadId;
  }
  const empty = chatThreads.find(
    (thread) => thread.messages.length === 0 && !isOpen(thread.id),
  );
  return (empty || addChatThread()).id;
}

// Windows share the list of chats, so each open panel needs every change.
function emitThreadsUpdate(): void {
  for (const agent of windowAgents.values()) agent.publishThreads();
}

async function logCompletedDownload(downloadId: number): Promise<void> {
  const [download] = await chrome.downloads.search({ id: downloadId });
  if (!download) return;
  // Chrome does not report which tab started a download.
  const agents = [...windowAgents.values()];
  const busy = agents.filter((agent) => agent.isBusy());
  for (const agent of busy.length ? busy : agents) {
    agent.logDownload(download);
  }
}

type WindowAgent = ReturnType<typeof createWindowAgent>;

function createWindowAgent(windowId: number | undefined) {
  let runningSession: RunningSession | undefined;
  let pendingTabAdoptions: Promise<unknown> = Promise.resolve();
  let interrupted:
    | Pick<RunningSession, "taskId" | "activeTabId" | "instruction" | "run">
    | undefined;
  let directChatTaskId: string | undefined;
  let activeTaskAbortController: AbortController | undefined;
  let pendingChatContinuation:
    | { instruction: string; question: string }
    | undefined;
  let logs: AgentLogEntry[] = [];
  // Empty until the stored chats are loaded.
  let activeThreadId = "";
  let pendingContextPrompt: ContextPrompt | undefined;
  let usageSnapshot: AgentUsageSnapshot = createEmptyUsageSnapshot();
  let pendingModelRequestCount = 0;
  let modelRetryStatus: ModelRetryStatus | undefined;
  const historyDisabledRunIds = new Set<string>();

  return {
    handleRuntimeMessage,
    handleTabCreated,
    handleTabRemoved,
    offerContextPrompt,
    publishThreads,
    isBusy,
    disableTrustedInput(): void {
      if (!runningSession) return;
      runningSession.trustedInputUnavailable = true;
      appendLog(
        "info",
        "Real input was turned off in the browser. This task continues with simulated input.",
      );
    },
    stopForClosedWindow(): void {
      if (isBusy()) stopCurrentTask("The browser window was closed.");
    },
    hasThreadOpen: (threadId: string) => activeThreadId === threadId,
    ownsTab: (tabId: number) =>
      Boolean(runningSession?.tabs.some((tab) => tab.tabId === tabId)),
    logDownload(download: chrome.downloads.DownloadItem): void {
      appendLog(
        "success",
        `Download complete: ${formatDownloadForLog(download)}`,
      );
    },
  };

  function notifySidePanel(message: BackgroundToSidePanelMessage): void {
    sendToSidePanels({
      ...message,
      windowId,
    } satisfies WindowScoped<BackgroundToSidePanelMessage>);
  }

  function requestModel(request: ModelHttpRequest): Promise<ModelHttpResponse> {
    return requestModelThroughSidePanel(request, windowId);
  }

  // Stays true after Stop until the task has finished its last writes.
  function isBusy(): boolean {
    return Boolean(activeTaskAbortController);
  }

  function getOtherAgents(): WindowAgent[] {
    return [...windowAgents]
      .filter(([id]) => id !== windowId)
      .map(([, agent]) => agent);
  }

  function isThreadBusyElsewhere(threadId: string): boolean {
    return getOtherAgents().some(
      (agent) => agent.isBusy() && agent.hasThreadOpen(threadId),
    );
  }

  function getChatMessages(): AgentChatMessage[] {
    return (
      chatThreads.find((thread) => thread.id === activeThreadId)?.messages || []
    );
  }

  function openThreadForTask(threadId: string | undefined): void {
    if (threadId && threadId !== activeThreadId) {
      // The panel can show an empty chat that was lost when the service worker restarted.
      if (!chatThreads.some((thread) => thread.id === threadId))
        addChatThread({ id: threadId });
      selectActiveThread(threadId);
    }
    if (isThreadBusyElsewhere(activeThreadId)) {
      selectActiveThread(addChatThread().id);
      appendLog(
        "info",
        "This chat has a task in another window, so the new task uses a new chat.",
      );
    }
  }

  function offerContextPrompt(contextPrompt: ContextPrompt): void {
    pendingContextPrompt = contextPrompt;
    notifySidePanel({ type: "AGENT_CONTEXT_PROMPT", ...contextPrompt });
  }

  function handleTabCreated(tab: chrome.tabs.Tab): void {
    const adoption = adoptTabOpenedByAgent(tab).catch((error: unknown) => {
      console.warn("[BYOK Agent] Could not adopt a new tab.", error);
    });
    pendingTabAdoptions = Promise.all([pendingTabAdoptions, adoption]);
  }

  function handleTabRemoved(tabId: number): void {
    if (!runningSession?.tabs.some((tab) => tab.tabId === tabId)) {
      return;
    }

    const closedTab = runningSession.tabs.find((tab) => tab.tabId === tabId);
    runningSession.activeParallelBatch?.stopWorkerByTabId(
      tabId,
      `Tracked tab ${closedTab?.alias || tabId} was closed.`,
    );
    runningSession.tabs = runningSession.tabs.filter(
      (tab) => tab.tabId !== tabId,
    );
    if (runningSession.activeTabId === tabId) {
      const fallbackTab = runningSession.tabs[0];
      if (!fallbackTab) {
        stopCurrentTask(`Tracked tab ${closedTab?.alias || tabId} was closed.`);
        return;
      }
      setActiveTrackedTab(runningSession, fallbackTab);
      appendLog(
        "warning",
        `Active tab ${closedTab?.alias || tabId} was closed. Switched tracking to ${fallbackTab.alias}.`,
      );
    }
  }

  async function handleRuntimeMessage(
    message: SidePanelToBackgroundMessage,
  ): Promise<unknown> {
    await chatMessagesReady;
    if (!activeThreadId) activeThreadId = chooseInitialThread();
    switch (message.type) {
      case "SIDEPANEL_SEND_CHAT":
        if (!message.settings) {
          return {
            ok: false,
            error:
              "The request has no selected configuration. Reload the extension and side panel before retrying.",
          };
        }
        openThreadForTask(message.options?.threadId);
        void startTask(
          message.message,
          "chat",
          message.settings,
          message.options,
        );
        return { ok: true };

      case "SIDEPANEL_RUN_TASK":
        if (!message.settings) {
          return {
            ok: false,
            error:
              "The request has no selected configuration. Reload the extension and side panel before retrying.",
          };
        }
        openThreadForTask(message.options?.threadId);
        void startTask(message.task, "run", message.settings, message.options);
        return { ok: true };

      case "SIDEPANEL_TEST_MODEL_CONNECTION":
        return message.target === "jev"
          ? testJevConnection(message.settings.jev?.apiKey || "", requestModel)
          : testModelConnection(message.settings, undefined, requestModel);

      case "SIDEPANEL_STOP_TASK":
        stopCurrentTask("Stopped by user.", "stopped");
        return { ok: true };

      case "SIDEPANEL_STOP_WORKER":
        if (runningSession?.activeParallelBatch?.stopWorker(message.workerId)) {
          appendLog("warning", `Stopped parallel worker ${message.workerId}.`);
          return { ok: true };
        }
        return { ok: false, error: "Worker is not active." };

      case "SIDEPANEL_FOCUS_TAB": {
        const session = runningSession;
        if (
          !session ||
          !session.tabs.some((tab) => tab.tabId === message.tabId)
        ) {
          return {
            ok: false,
            error: "Tab is not owned by the current agent run.",
          };
        }
        await chrome.tabs.update(message.tabId, { active: true });
        if (typeof session.windowId === "number") {
          await chrome.windows.update(session.windowId, { focused: true });
        }
        return { ok: true };
      }

      case "SIDEPANEL_LIST_OPEN_TABS": {
        const allTabs = await chrome.tabs.query(
          windowId === undefined ? { currentWindow: true } : { windowId },
        );
        const tabs: OpenTabInfo[] = allTabs
          .filter(
            (t): t is chrome.tabs.Tab & { id: number; url: string } =>
              typeof t.id === "number" && isSupportedTabUrl(t.url),
          )
          .map((t) => ({
            tabId: t.id,
            windowId: t.windowId,
            title: t.title || t.url,
            url: t.url,
            active: Boolean(t.active),
            favIconUrl: t.favIconUrl,
          }));
        return { ok: true, tabs };
      }

      case "SIDEPANEL_GET_PAGE_SELECTION": {
        const tab = await getActiveTab(windowId);
        if (!tab?.id || !isSupportedTabUrl(tab.url)) {
          return { ok: true, selection: null };
        }
        try {
          const selection = await sendTabMessage<PageSelectionInfo>(tab.id, {
            type: "CONTENT_GET_SELECTION",
          });
          return {
            ok: true,
            selection: selection?.text?.trim() ? selection : null,
          };
        } catch {
          return { ok: true, selection: null };
        }
      }

      case "SIDEPANEL_CONSUME_CONTEXT_PROMPT": {
        const payload = pendingContextPrompt || null;
        pendingContextPrompt = undefined;
        return { ok: true, contextPrompt: payload };
      }

      case "SIDEPANEL_SELECT_THREAD": {
        selectActiveThread(message.threadId);
        await persistActiveChatThreads();
        emitThreadsUpdate();
        return {
          ok: true,
          activeThreadId,
          threads: chatThreads,
          chatMessages: getChatMessages(),
        };
      }

      case "SIDEPANEL_CREATE_THREAD": {
        const title = message.title?.trim().slice(0, 80) || "New chat";
        selectActiveThread(addChatThread({ title }).id);
        await persistActiveChatThreads();
        emitThreadsUpdate();
        return {
          ok: true,
          activeThreadId,
          threads: chatThreads,
          chatMessages: getChatMessages(),
        };
      }

      case "SIDEPANEL_RENAME_THREAD": {
        const nextTitle = message.title.trim().slice(0, 80);
        if (nextTitle) {
          chatThreads = chatThreads.map((t) =>
            t.id === message.threadId
              ? { ...t, title: nextTitle, updatedAt: Date.now() }
              : t,
          );
          await persistActiveChatThreads();
          emitThreadsUpdate();
        }
        return { ok: true, activeThreadId, threads: chatThreads };
      }

      case "SIDEPANEL_DELETE_THREAD": {
        if (isThreadBusyElsewhere(message.threadId)) {
          return {
            ok: false,
            error:
              "A task in another window uses this chat. Stop that task first.",
          };
        }
        chatThreads = chatThreads.filter((t) => t.id !== message.threadId);
        if (chatThreads.length === 0) addChatThread();
        if (activeThreadId === message.threadId)
          activeThreadId = chatThreads[0].id;
        pendingChatContinuation = undefined;
        await persistActiveChatThreads();
        emitThreadsUpdate();
        return {
          ok: true,
          activeThreadId,
          threads: chatThreads,
          chatMessages: getChatMessages(),
        };
      }

      case "SIDEPANEL_CLEAR_CHAT":
        if (isThreadBusyElsewhere(activeThreadId)) {
          return {
            ok: false,
            error:
              "A task in another window uses this chat. Stop that task first.",
          };
        }
        pendingChatContinuation = undefined;
        setChatMessages([]);
        await enqueueChatMessagesClear();
        await persistActiveChatThreads();
        notifySidePanel({
          type: "AGENT_CHAT_CLEARED",
          threadId: activeThreadId,
        } satisfies BackgroundToSidePanelMessage);
        emitThreadsUpdate();
        return { ok: true };

      case "SIDEPANEL_GET_STATE":
        return {
          running: Boolean(
            (runningSession && !runningSession.stopped) || directChatTaskId,
          ),
          waitingForModel: pendingModelRequestCount > 0,
          modelRetryStatus,
          logs: logs.filter((entry) => !isHiddenActionLog(entry.message)),
          chatMessages: getChatMessages(),
          threads: chatThreads,
          activeThreadId,
          usage: usageSnapshot,
          workers: runningSession?.parallelWorkers || [],
        };

      default:
        return { ok: false, error: "Unsupported message." };
    }
  }

  async function startTask(
    task: string,
    source: "chat" | "run",
    settings: AgentSettings,
    options?: ChatSendOptions,
  ): Promise<void> {
    const checkpoint =
      options?.retryRunId && interrupted?.taskId === options.retryRunId
        ? interrupted
        : undefined;
    const submittedTask = checkpoint?.run.task || task.trim();
    if (!submittedTask) {
      appendLog("warning", "Enter a task first.");
      return;
    }

    if (runningSession || directChatTaskId || activeTaskAbortController) {
      stopCurrentTask("Starting a new task.");
    }

    const taskId = createId("task");
    const taskAbortController = new AbortController();
    activeTaskAbortController = taskAbortController;
    const priorChatMessages = getChatMessages().slice();
    const continuation =
      source === "chat" ? pendingChatContinuation : undefined;
    const allowChatMode = source === "chat" && !continuation && !checkpoint;
    const selectionBlock = options?.selection?.text?.trim()
      ? `\n\n[User-selected text from ${options.selection.title || options.selection.url}]:\n"""\n${options.selection.text.trim().slice(0, 6_000)}\n"""`
      : "";
    const enrichedTask = `${submittedTask}${selectionBlock}`;
    const agentInstruction =
      checkpoint?.instruction ||
      (continuation
        ? buildContinuationInstruction(continuation, enrichedTask)
        : source === "chat"
          ? buildContextualChatInstruction(priorChatMessages, enrichedTask)
          : enrichedTask);
    if (source === "chat") {
      pendingChatContinuation = undefined;
    }

    const referencedTabMeta: Array<{ title: string; url: string }> = [];
    const requestedTabIds = (options?.tabIds || []).filter(
      (id): id is number => typeof id === "number",
    );
    const extraTabsToAdopt: chrome.tabs.Tab[] = [];
    for (const tabId of requestedTabIds) {
      const t = await getTabSafely(tabId);
      if (
        t?.id &&
        isSupportedTabUrl(t.url) &&
        (windowId === undefined || t.windowId === windowId)
      ) {
        extraTabsToAdopt.push(t);
        referencedTabMeta.push({
          title: t.title || t.url || "",
          url: t.url || "",
        });
      }
    }
    const userImages: AgentChatAttachment[] = (options?.images || []).slice(
      0,
      4,
    );

    appendChatMessage("user", submittedTask, "message", taskId, {
      attachments: userImages.map((img) => ({
        id: img.id,
        name: img.name,
        type: img.type,
      })),
      referencedTabs: referencedTabMeta,
    });
    try {
      if (!hasRequiredCredentials(settings)) {
        reportTaskError(
          taskId,
          "Add an API key (or configure a local Ollama/LM Studio URL) in Settings before running a task.",
        );
        return;
      }
      if (!settings.model.trim()) {
        reportTaskError(
          taskId,
          "Add a model name in Settings before running a task.",
        );
        return;
      }
      if (settings.saveRunHistory) {
        historyDisabledRunIds.delete(taskId);
      } else {
        historyDisabledRunIds.add(taskId);
      }

      const tab = checkpoint
        ? await getTabSafely(checkpoint.activeTabId)
        : await getActiveTab(windowId);
      const checkpointMoved =
        checkpoint && windowId !== undefined && tab?.windowId !== windowId;
      if (!tab?.id || !isSupportedTabUrl(tab.url) || checkpointMoved) {
        if (checkpoint) {
          reportTaskError(
            taskId,
            "Reopen the task page and run the original request again.",
          );
          return;
        }
        if (allowChatMode) {
          await answerDirectChat(
            enrichedTask,
            priorChatMessages,
            taskId,
            settings,
            taskAbortController.signal,
            userImages,
          );
          return;
        }
        reportTaskError(
          taskId,
          "Open an http(s) webpage before running the agent. Browser internal pages are blocked.",
        );
        return;
      }

      if (getOtherAgents().some((agent) => agent.ownsTab(tab.id!))) {
        reportTaskError(
          taskId,
          "A task from another window uses this tab. Stop that task or open another tab.",
        );
        return;
      }

      // If user selected text or pasted images without referencing extra tabs or explicit browser automation,
      // check if it's purely a direct selection/image Q&A in chat mode when no browser page action is requested.
      usageSnapshot = createEmptyUsageSnapshot(settings);
      runningSession = createRunningSession(
        taskId,
        submittedTask,
        agentInstruction,
        tab,
        usageSnapshot,
        !allowChatMode,
        taskAbortController.signal,
        settings,
      );
      // Adopt user-referenced @tabs into the session so the agent can read/switch between them.
      for (const extraTab of extraTabsToAdopt) {
        if (
          typeof extraTab.id === "number" &&
          extraTab.id !== tab.id &&
          runningSession.tabs.length < MAX_TRACKED_TABS &&
          !runningSession.tabs.some(
            (existing) => existing.tabId === extraTab.id,
          )
        ) {
          const adopted = addTrackedTab(runningSession, extraTab, "seed");
          appendLog(
            "info",
            `Attached referenced tab ${adopted.alias}: ${extraTab.title || extraTab.url}`,
          );
        }
      }
      await persistRunReport(runningSession.run);
      emitUsage();
      emitStatus();
      appendLog(
        "info",
        `Task started on ${new URL(tab.url).hostname} as tab-1.`,
      );

      let previousResult: string | undefined;
      if (checkpoint) {
        const previous = checkpoint.run;
        runningSession.run.requirements = structuredClone(
          previous.requirements,
        );
        runningSession.run.evidence = previous.evidence.slice();
        runningSession.run.findings = previous.findings.slice();
        runningSession.run.extractedData = previous.extractedData?.slice();
        previousResult = [
          "Resuming an unfinished task. Check the current page before acting. Do not repeat completed actions.",
          ...previous.evidence.slice(-8).map((entry) => entry.summary),
          previous.failureReason,
        ].join("\n");
        interrupted = undefined;
      }
      let jevProgress = false;
      const jevFast =
        settings.jev?.mode === "fast" && Boolean(settings.jev.apiKey.trim());
      // A resumed task starts with the LLM, which checks the page before Jev may continue.
      let resumeJev = jevFast && Boolean(checkpoint);
      let unsuccessfulJevReturns = 0;
      const jevHistory: JevHistoryEntry[] = checkpoint
        ? [
            {
              action: "Earlier unfinished run",
              url: checkpoint.run.startUrl,
              result: (previousResult || "").slice(0, 1_200),
            },
          ]
        : [];
      if (!checkpoint && jevFast) {
        const outcome = await runJevActionTask(
          runningSession,
          settings,
          jevHistory,
        );
        if (!outcome.fallback || isStopped(taskId)) return;
        previousResult = outcome.fallback;
        jevProgress = outcome.madeProgress;
        resumeJev = outcome.resumeAllowed !== false;
        logJevHandover(outcome.fallback);
      }
      const completedInputActions = new Set<string>();
      const checkForLoop = createLoopGuard();
      let beforeLastActions:
        | { tabId: number; observation: PageObservation }
        | undefined;
      let ledgerNotes: string[] = [];
      let finishedEntries = countFinishedEntries(runningSession.run);
      let stepsSinceLedgerProgress = 0;
      for (let step = 1; step <= settings.maxSteps; step += 1) {
        if (isStopped(taskId)) {
          break;
        }

        const session = runningSession;
        if (!session || session.taskId !== taskId) {
          break;
        }

        await refreshTrackedTabs(session);
        if (isStopped(taskId)) {
          break;
        }
        assertOwnedTabId(session, session.activeTabId);
        let observation = await observePage(session.activeTabId);
        updateTrackedTabFromObservation(
          session,
          session.activeTabId,
          observation,
        );
        recordObservationEvidence(session, observation);
        appendLog(
          "info",
          `Observed ${session.activeTabAlias}: ${observation.title || observation.url}`,
        );
        const stepNotes = [
          beforeLastActions?.tabId === session.activeTabId
            ? describePageChange(beforeLastActions.observation, observation)
            : "",
          ...ledgerNotes,
        ].filter(Boolean);
        if (stepNotes.length) {
          previousResult = [previousResult, ...stepNotes]
            .filter(Boolean)
            .join("\n");
        }
        beforeLastActions = undefined;
        ledgerNotes = [];
        const stagedFiles = await loadStagedUploadFiles();
        const stagedFile = stagedFiles[0];
        const recentDownloads = await getRecentDownloadsForPrompt(
          MAX_DOWNLOADS_FOR_PROMPT,
        );
        const documentContext = session.pendingDocument;
        const screenshotContext = session.visionDisabled
          ? undefined
          : session.pendingScreenshot;
        const stepUserImages =
          step === 1 && !session.visionDisabled && userImages.length > 0
            ? userImages
            : undefined;

        if (
          settings.jev?.mode === "shadow" &&
          settings.jev.apiKey.trim() &&
          !documentContext &&
          !screenshotContext &&
          !stepUserImages &&
          stagedFiles.length === 0
        ) {
          pendingModelRequestCount += 1;
          emitModelStatus();
          try {
            const decision = await requestJevAction(
              {
                apiKey: settings.jev.apiKey,
                goal: agentInstruction,
                observation,
                history: [],
                allowTextHelper: true,
                signal: session.abortSignal,
              },
              requestModel,
            );
            recordJevDecision(session, decision, "shadow");
          } catch (error) {
            if (session.abortSignal.aborted)
              throw new ModelRequestCancelledError();
            appendLog(
              "warning",
              "Jev shadow decision unavailable; the LLM remains in control.",
            );
          } finally {
            pendingModelRequestCount = Math.max(
              0,
              pendingModelRequestCount - 1,
            );
            emitModelStatus();
          }
          observation = await observePage(session.activeTabId);
        }
        if (isStopped(taskId)) {
          break;
        }

        const promptArgs = {
          task: agentInstruction,
          observation,
          step,
          maxSteps: settings.maxSteps,
          observationTokenLimit: settings.observationTokenLimit,
          maxActionsPerResponse: settings.maxActionsPerResponse,
          previousResult,
          tabs: getPromptTabs(session),
          activeTabAlias: session.activeTabAlias,
          findings: getPromptFindings(session),
          totalFindingCount: session.run.findings.length,
          requirements: session.run.requirements,
          evidence: session.run.evidence,
          document: documentContext,
          screenshot: screenshotContext,
          stagedFile: stagedFile ? toPromptStagedFile(stagedFile) : undefined,
          stagedFiles: stagedFiles.map(toPromptStagedFile),
          userImages: stepUserImages,
          downloads: recentDownloads,
          allowChatMode: allowChatMode && step === 1 && !jevProgress,
          autonomous: settings.autonomous,
        };

        const stepSettings =
          screenshotContext || stepUserImages
            ? resolveRoleSettings(settings, "synthesis")
            : settings;

        let modelResponse: AgentModelResponse;
        {
          let messages = buildAgentMessages(promptArgs);
          logPromptBeforeModelCall(step, messages);
          try {
            let modelResult;
            try {
              modelResult = await requestModelStep(
                stepSettings,
                messages,
                session.abortSignal,
              );
            } catch (error) {
              if (
                (!screenshotContext && !stepUserImages) ||
                !isVisionUnsupportedError(error)
              ) {
                throw error;
              }
              if (error instanceof ModelClientError && error.usage) {
                recordUsageEvent(error.usage, stepSettings);
              }
              session.visionDisabled = true;
              session.pendingScreenshot = undefined;
              appendLog(
                "warning",
                "The configured model rejected image input. Retrying this step with text-only context; visual inspection is disabled for this run.",
              );
              messages = buildAgentMessages({
                ...promptArgs,
                screenshot: undefined,
                userImages: undefined,
              });
              logPromptBeforeModelCall(step, messages);
              modelResult = await requestModelStep(
                settings,
                messages,
                session.abortSignal,
              );
            }
            if (session.pendingDocument === documentContext) {
              session.pendingDocument = undefined;
            }
            if (
              screenshotContext &&
              session.pendingScreenshot === screenshotContext
            ) {
              session.pendingScreenshot = undefined;
              recordVisualEvidence(
                session,
                screenshotContext,
                modelResult.response.thought_summary,
              );
            }
            recordUsageEvent(modelResult.usage, stepSettings);
            modelResponse = modelResult.response;
          } catch (error) {
            if (error instanceof ModelClientError && error.usage) {
              recordUsageEvent(error.usage, settings);
            }
            if (
              error instanceof ModelClientError &&
              /JSON|schema/i.test(error.message)
            ) {
              previousResult = buildModelErrorProgress(
                previousResult,
                error.message,
              );
              appendLog(
                "warning",
                `${error.message} Asking the model to continue with valid action JSON.`,
                formatModelErrorDetails(error),
              );
              await sleep(450);
              continue;
            }
            throw error;
          }
        }

        const plannedActions = getPlannedActions(
          modelResponse,
          settings.maxActionsPerResponse,
        );
        const directChatAnswer = getDirectChatAnswer(
          modelResponse,
          plannedActions,
          promptArgs.allowChatMode,
        );
        if (modelResponse.mode === "chat" && promptArgs.allowChatMode) {
          if (!directChatAnswer) {
            throw new Error(
              "The model selected chat mode without returning one done action containing a direct answer.",
            );
          }
          finishRun(session, "completed", undefined, directChatAnswer);
          appendChatMessage("assistant", directChatAnswer, "answer", taskId);
          appendLog("success", "Conversational response sent to Chat.");
          return;
        }

        if (!session.runPersistenceEnabled) {
          session.runPersistenceEnabled = true;
          await persistRunReport(session.run);
        }

        initializeRequirements(
          session,
          agentInstruction,
          modelResponse.requirements,
        );
        const rejectedUpdates = applyRequirementUpdates(
          session,
          modelResponse.requirementUpdates,
        );
        if (rejectedUpdates.length) {
          ledgerNotes.push(
            `Requirement updates that were not saved: ${rejectedUpdates.join(" ")}`,
          );
        }
        const nowFinished = countFinishedEntries(session.run);
        stepsSinceLedgerProgress =
          nowFinished === finishedEntries ? stepsSinceLedgerProgress + 1 : 0;
        finishedEntries = nowFinished;
        if (stepsSinceLedgerProgress >= STEPS_BEFORE_LEDGER_REMINDER) {
          stepsSinceLedgerProgress = 0;
          ledgerNotes.push(
            `No requirement or item was marked satisfied in the last ${STEPS_BEFORE_LEDGER_REMINDER} steps. If one is finished, send requirementUpdates for it with evidence IDs. If none is, change your approach.`,
          );
        }

        appendLog(
          "info",
          `${getConsolePlanSummary(modelResponse, plannedActions)} Next: ${formatActions(plannedActions)}.`,
        );

        const safety = validateAgentAction({
          modelResponse,
          task: submittedTask,
          observation,
          screenshotShown:
            Boolean(screenshotContext) && !session.visionDisabled,
        });
        if (!safety.allowed) {
          if (safety.recoverable) {
            previousResult = safety.reason;
            appendLog("warning", safety.reason);
            if (await attachScreenshotWhenStuck(session, true))
              previousResult = `${previousResult}\n${STUCK_SCREENSHOT_NOTE}`;
            continue;
          }
          finishRun(session, "blocked", safety.reason, safety.reason);
          appendChatMessage("assistant", safety.reason, "question", taskId);
          break;
        }
        const loopVerdict = checkForLoop(
          observation,
          plannedActions,
          session.activeTabAlias,
        );
        if (loopVerdict === "stop") {
          stopRepeatingRun(session);
          break;
        }
        const loopResult = await handlePlannedActions(
          modelResponse,
          plannedActions,
          completedInputActions,
          taskId,
          observation,
        );
        previousResult = buildPreviousResultForModel(loopResult);
        if (
          plannedActions.some(
            (action) =>
              action.type !== "scroll" &&
              action.type !== "find_in_page" &&
              needsAutomaticDomSettlement([action]),
          )
        ) {
          beforeLastActions = { tabId: session.activeTabId, observation };
        }
        appendLog(
          loopResult.ok
            ? "success"
            : loopResult.recoverable
              ? "warning"
              : "error",
          loopResult.message,
        );
        queueRunReportSave(session.run);

        if (loopResult.shouldStop || isStopped(taskId)) {
          break;
        }
        if (!loopResult.ok && !loopResult.recoverable) {
          const message = `The task stopped because an action failed: ${loopResult.message}`;
          finishRun(session, "failed", message);
          const { activeTabId, instruction, run } = session;
          interrupted = { taskId, activeTabId, instruction, run };
          appendChatMessage("assistant", message, "error", taskId);
          break;
        }

        await settleAfterActions(session, plannedActions, taskId);

        // The page data may not show what a click by position did, for example on a canvas.
        if (
          plannedActions.some((action) => action.type === "click_at") &&
          !session.pendingScreenshot
        ) {
          await captureScreenshotForSession(session).catch(() => undefined);
        }

        if (await attachScreenshotWhenStuck(session, !loopResult.ok)) {
          previousResult = `${previousResult}\n${STUCK_SCREENSHOT_NOTE}`;
        }
        if (loopVerdict === "warn") {
          appendLog(
            "warning",
            "The same actions keep leaving the page unchanged.",
          );
          previousResult = `${previousResult}\n${REPEATED_ACTIONS_NOTE}`;
          if (
            !session.visionDisabled &&
            !session.pendingScreenshot &&
            session.autoScreenshots < MAX_AUTO_SCREENSHOTS_PER_RUN
          ) {
            session.autoScreenshots += 1;
            await captureScreenshotForSession(session).catch(() => undefined);
          }
        }

        if (
          resumeJev &&
          loopResult.ok &&
          !loopResult.recoverable &&
          loopResult.completedActions.length > 0 &&
          !session.pendingDocument &&
          !session.pendingScreenshot &&
          !stagedFile &&
          !isStopped(taskId)
        ) {
          await refreshTrackedTabs(session);
          if (isStopped(taskId)) break;
          assertOwnedTabId(session, session.activeTabId);
          const fresh = await observePage(session.activeTabId);
          if (isStopped(taskId)) break;
          if (semanticPageKey(fresh) !== semanticPageKey(observation)) {
            jevHistory.push({
              action: "LLM recovery batch",
              url: fresh.url,
              result: loopResult.completedActions.join(" ").slice(0, 1_200),
            });
            appendLog(
              "info",
              "LLM recovery batch completed and the page changed. Returning control to Jev.",
            );
            beforeLastActions = undefined;
            const outcome = await runJevActionTask(
              session,
              settings,
              jevHistory,
              fresh,
            );
            if (!outcome.fallback || isStopped(taskId)) break;
            previousResult = outcome.fallback;
            jevProgress ||= outcome.madeProgress;
            unsuccessfulJevReturns = outcome.madeProgress
              ? 0
              : unsuccessfulJevReturns + 1;
            resumeJev =
              outcome.resumeAllowed !== false && unsuccessfulJevReturns < 2;
            logJevHandover(outcome.fallback);
            if (!resumeJev) {
              appendLog(
                "info",
                outcome.resumeAllowed === false
                  ? "Jev cannot resume for this run. The LLM will continue."
                  : "Jev returned without executing actions twice. The LLM will continue to avoid repeated handoffs.",
              );
            }
          }
        }
      }

      if (
        !isStopped(taskId) &&
        runningSession?.taskId === taskId &&
        runningSession.run.status === "running"
      ) {
        const message =
          "The task reached the configured maximum number of steps before it could finish.";
        finishRun(runningSession, "step_limit", message);
        const { activeTabId, instruction, run } = runningSession;
        interrupted = { taskId, activeTabId, instruction, run };
        appendChatMessage("assistant", message, "error", taskId);
        appendLog("info", "Task loop finished.");
      }
    } catch (error) {
      if (
        error instanceof ModelRequestCancelledError &&
        taskAbortController.signal.aborted
      ) {
        return;
      }
      const message = getErrorMessage(error);
      if (
        runningSession?.taskId === taskId &&
        runningSession.run.status === "running"
      ) {
        finishRun(runningSession, "failed", message);
        const { activeTabId, instruction, run } = runningSession;
        interrupted = { taskId, activeTabId, instruction, run };
      }
      reportTaskError(taskId, message, formatModelErrorDetails(error));
    } finally {
      if (runningSession?.taskId === taskId) {
        runningSession.parallelWorkers = [];
        emitWorkers([]);
        await detachTrustedInput(windowId);
        await persistRunReport(runningSession.run);
        runningSession = undefined;
        emitStatus();
      }
      historyDisabledRunIds.delete(taskId);
      if (activeTaskAbortController === taskAbortController) {
        activeTaskAbortController = undefined;
      }
    }
  }

  function stopRepeatingRun(session: RunningSession): void {
    const message =
      "I stopped because the same actions kept leaving the page unchanged. Check the page, then tell me what to try instead.";
    const { activeTabId, instruction, run, taskId } = session;
    const autonomous = session.settings.autonomous;
    finishRun(session, autonomous ? "partial" : "blocked", message, message);
    if (!autonomous)
      pendingChatContinuation = { instruction, question: message };
    interrupted = { taskId, activeTabId, instruction, run };
    appendChatMessage(
      "assistant",
      message,
      autonomous ? "answer" : "question",
      taskId,
    );
    appendLog("warning", message);
  }

  function logJevHandover(reason: string): void {
    appendLog(
      "info",
      `Jev returned control to the configured LLM planner: ${reason.split("\n")[0]}`,
    );
  }

  // Slow servers leave the old page in place after a click. Without this, Jev would judge that page again.
  async function waitForStartedNavigation(
    taskId: string,
    tabId: number,
  ): Promise<boolean> {
    const startedAt = Date.now();
    let loading = false;
    while (
      !isStopped(taskId) &&
      Date.now() - startedAt < TAB_SETTLE_TIMEOUT_MS
    ) {
      const tab = await getTabSafely(tabId);
      if (tab?.status !== "loading" && !tab?.pendingUrl) break;
      loading = true;
      await sleep(50);
    }
    return loading;
  }

  async function runJevActionTask(
    session: RunningSession,
    settings: AgentSettings,
    history: JevHistoryEntry[] = [],
    initialObservation?: PageObservation,
  ): Promise<{
    fallback?: string;
    madeProgress: boolean;
    resumeAllowed?: boolean;
  }> {
    let tabId = session.activeTabId;
    const initialHistoryLength = history.length;
    const repetitions = new Map<string, number>();
    let nextObservation = initialObservation;
    let staleRetries = 0;
    let waitingSteps = 0;
    let totalWaits = 0;
    const actionCounts = new Map<string, number>();
    let pendingText: { key: string; text: string } | undefined;
    const stop = (message: string) => {
      applyRequirementUpdates(
        session,
        session.run.requirements.map((requirement) => ({
          requirementId: requirement.id,
          status: "blocked",
          blockedReason: message,
        })),
      );
      finishRun(session, "blocked", message, message);
      appendChatMessage("assistant", message, "answer", session.taskId);
      appendLog("warning", message);
    };
    const defer = (reason: string, resumeAllowed = true) => ({
      fallback: `${reason}\nActions already completed (do not repeat): ${JSON.stringify(history.slice(-15))}`,
      madeProgress: history.length > initialHistoryLength,
      resumeAllowed,
    });
    const readOwnedPage = async () => {
      await refreshTrackedTabs(session);
      if (isStopped(session.taskId)) {
        throw new ModelRequestCancelledError();
      }
      // The active tab changes when it is closed. The fresh page then differs from the one Jev judged,
      // so every caller decides again instead of acting.
      if (session.activeTabId !== tabId) {
        tabId = session.activeTabId;
        await waitForStartedNavigation(session.taskId, tabId);
      }
      assertOwnedTabId(session, tabId);
      return observePage(tabId);
    };
    // Returns the first changed page, the unchanged page after all samples, or nothing once stopped.
    const waitForChange = async (
      observation: PageObservation,
      samples: number,
      intervalMs: number,
    ) => {
      let fresh = observation;
      for (
        let sample = 0;
        sample < samples &&
        semanticPageKey(fresh) === semanticPageKey(observation);
        sample += 1
      ) {
        await sleep(intervalMs);
        if (isStopped(session.taskId)) return undefined;
        fresh = await readOwnedPage();
      }
      return fresh;
    };
    const decide = async (observation: PageObservation) => {
      pendingModelRequestCount += 1;
      emitModelStatus();
      try {
        const decision = await requestJevAction(
          {
            apiKey: settings.jev!.apiKey,
            goal: session.instruction,
            observation,
            history,
            allowTextHelper: true,
            signal: session.abortSignal,
          },
          requestModel,
        );
        recordJevDecision(
          session,
          decision,
          decision.kind === "fallback" ? "fallback" : "fast",
        );
        return decision;
      } finally {
        pendingModelRequestCount = Math.max(0, pendingModelRequestCount - 1);
        emitModelStatus();
      }
    };

    if (await loadStagedUploadFile()) {
      if (isStopped(session.taskId)) return { madeProgress: false };
      return defer(
        "Jev cannot operate on staged uploads. Use the LLM planner for this task.",
        false,
      );
    }
    while (!isStopped(session.taskId)) {
      await refreshTrackedTabs(session);
      if (isStopped(session.taskId))
        return { madeProgress: history.length > initialHistoryLength };
      if (session.activeTabId !== tabId) nextObservation = undefined;
      const observation = nextObservation || (await readOwnedPage());
      nextObservation = undefined;
      updateTrackedTabFromObservation(session, tabId, observation);
      recordObservationEvidence(session, observation);
      let result: JevActionDecision;
      try {
        result = await decide(observation);
      } catch (error) {
        if (session.abortSignal.aborted) throw new ModelRequestCancelledError();
        if (error instanceof JevDecisionError) {
          recordJevDecision(
            session,
            { kind: "fallback", operation: "fallback", reason: error.message },
            "fallback",
            error.elapsedMs,
          );
        }
        return defer(
          error instanceof Error ? error.message : "Jev request failed.",
          error instanceof JevDecisionError && error.transient,
        );
      }
      if (isStopped(session.taskId))
        return { madeProgress: history.length > initialHistoryLength };
      if (result.kind === "fallback") return defer(result.reason);
      if (!session.runPersistenceEnabled) session.runPersistenceEnabled = true;
      initializeRequirements(session, session.instruction, [
        { text: session.instruction },
      ]);
      if (result.kind === "done") {
        const fresh = await readOwnedPage();
        if (semanticPageKey(fresh) !== semanticPageKey(observation)) {
          if (++staleRetries > 2)
            return defer(
              "The page kept changing during completion verification.",
            );
          nextObservation = fresh;
          continue;
        }
        recordObservationEvidence(session, fresh);
        const evidence = session.run.evidence.at(-1);
        applyRequirementUpdates(
          session,
          session.run.requirements.map((requirement) => ({
            requirementId: requirement.id,
            status: "satisfied",
            evidenceIds: evidence ? [evidence.id] : [],
          })),
        );
        if (getCompletionLedgerIssues(session.run, "completed").length) {
          return defer("The observation ledger did not verify completion.");
        }
        const report = `Jev verified the requested browser outcome on: ${observation.title.slice(0, 180) || "Page"}\n\n${observation.url}`;
        finishRun(session, "completed", undefined, report);
        appendChatMessage("assistant", report, "answer", session.taskId);
        appendLog("success", "Jev browser task completed.");
        return { madeProgress: history.length > initialHistoryLength };
      }
      if (result.kind === "wait") {
        if (++waitingSteps > 5 || ++totalWaits > MAX_JEV_WAITS)
          return defer("The page did not become ready after repeated waits.");
        const fresh = await waitForChange(observation, 10, 100);
        if (!fresh)
          return { madeProgress: history.length > initialHistoryLength };
        if (semanticPageKey(fresh) !== semanticPageKey(observation))
          waitingSteps = 0;
        nextObservation = fresh;
        continue;
      }
      waitingSteps = 0;
      const action = result.action!;
      const repeatKey = progressKey(observation, action);
      const attempts = (repetitions.get(repeatKey) || 0) + 1;
      repetitions.set(repeatKey, attempts);
      // Repeating an action on an unchanged page can submit twice, so its effect gets time to show first.
      if (attempts > 1) {
        const fresh = await waitForChange(observation, 8, 100);
        if (!fresh)
          return { madeProgress: history.length > initialHistoryLength };
        if (semanticPageKey(fresh) !== semanticPageKey(observation)) {
          nextObservation = fresh;
          continue;
        }
        if (attempts > 2)
          return defer(
            `No progress after repeated ${action.type} actions. Inspect the page before retrying.`,
          );
      }
      const actionKey = JSON.stringify([
        observation.url,
        action.type,
        action.elementId,
        action.direction,
      ]);
      const actionCount = (actionCounts.get(actionKey) || 0) + 1;
      actionCounts.set(actionKey, actionCount);
      if (actionCount > MAX_JEV_SAME_ACTION)
        return defer(
          `The same ${action.type} action ran ${MAX_JEV_SAME_ACTION} times on this page. Check whether it still helps.`,
        );
      if (result.kind === "text") {
        const context = jevFieldContext(
          session.instruction,
          action,
          observation,
          history,
        );
        const key = JSON.stringify(context);
        if (pendingText?.key !== key) {
          pendingModelRequestCount += 1;
          emitModelStatus();
          try {
            if (usageSnapshot.jev)
              usageSnapshot.jev.helperRequests =
                (usageSnapshot.jev.helperRequests || 0) + 1;
            const helper = await requestFieldText(
              settings,
              context,
              session.abortSignal,
              requestModel,
            );
            recordUsageEvent(helper.usage, settings);
            pendingText = { key, text: helper.text };
          } catch (error) {
            if (session.abortSignal.aborted)
              throw new ModelRequestCancelledError();
            if (error instanceof ModelClientError && error.usage)
              recordUsageEvent(error.usage, settings);
            return defer(
              error instanceof Error
                ? error.message
                : "Field text generation failed.",
              false,
            );
          } finally {
            pendingModelRequestCount = Math.max(
              0,
              pendingModelRequestCount - 1,
            );
            emitModelStatus();
          }
        }
        action.text = pendingText.text;
        const fresh = await readOwnedPage();
        if (
          JSON.stringify(
            jevFieldContext(session.instruction, action, fresh, history),
          ) !== key
        ) {
          pendingText = undefined;
          if (++staleRetries > 2)
            return defer(
              "The field context kept changing during text generation. Nothing was typed.",
            );
          nextObservation = fresh;
          continue;
        }
      }
      if (isStopped(session.taskId))
        return { madeProgress: history.length > initialHistoryLength };
      assertOwnedTabId(session, tabId);
      appendStepLog(
        session,
        action,
        observation.elements.find((element) => element.id === action.elementId),
      );
      const knownTabs = new Set(session.tabs.map((tab) => tab.tabId));
      const executed = await executeAction(tabId, action);
      if (isStopped(session.taskId))
        return { madeProgress: history.length > initialHistoryLength };
      // The page can unload before it answers. A new document or URL shows that the click worked.
      const leftPage =
        !executed.notExecuted &&
        executed.observation !== undefined &&
        (executed.observation.documentId !== observation.documentId ||
          executed.observation.url !== observation.url);
      if ((!executed.ok || executed.recoverable) && !leftPage) {
        if (executed.notExecuted && executed.recoverable) {
          if (++staleRetries > 2)
            return defer(
              `Jev could not run the action, and nothing was changed: ${executed.message}`,
            );
          repetitions.set(repeatKey, attempts - 1);
          nextObservation = executed.observation;
          continue;
        }
        stop(`Jev stopped after an unverified action: ${executed.message}`);
        return { madeProgress: history.length > initialHistoryLength };
      }
      staleRetries = 0;
      pendingText = undefined;
      history.push({
        action: action.type,
        target: action.elementId,
        url: observation.url,
        result: executed.message.slice(0, 300),
      });
      if (executed.observation) {
        updateTrackedTabFromObservation(session, tabId, executed.observation);
      }
      recordActionEvidence(
        session,
        action,
        executed.message,
        observation.elements.find((element) => element.id === action.elementId),
      );
      queueRunReportSave(session.run);
      nextObservation = executed.observation;
      if (action.type !== "click") continue;
      await pendingTabAdoptions;
      if (isStopped(session.taskId))
        return { madeProgress: history.length > initialHistoryLength };
      const openedTab = session.tabs.find((tab) => !knownTabs.has(tab.tabId));
      if (openedTab) {
        await waitForStartedNavigation(session.taskId, openedTab.tabId);
        const opened = await observePageSafely(openedTab.tabId);
        if (isStopped(session.taskId))
          return { madeProgress: history.length > initialHistoryLength };
        if (!opened)
          return defer(
            `The click opened ${openedTab.alias}, which Jev cannot read.`,
          );
        setActiveTrackedTab(session, openedTab);
        tabId = openedTab.tabId;
        nextObservation = opened;
        appendLog(
          "info",
          `Jev continues in ${openedTab.alias}, which the click opened.`,
        );
      } else if (await waitForStartedNavigation(session.taskId, tabId)) {
        nextObservation = undefined;
      }
    }
    return { madeProgress: history.length > initialHistoryLength };
  }

  function recordJevDecision(
    session: RunningSession,
    decision: JevActionDecision,
    outcome: "fast" | "shadow" | "fallback",
    elapsedMs?: number,
  ): void {
    const answer = decision.result?.answers.operation;
    if (answer || elapsedMs !== undefined) {
      usageSnapshot = {
        ...usageSnapshot,
        jev: addJevUsage(usageSnapshot.jev, {
          outcome,
          message: decision.reason,
          elapsedMs,
          decision:
            answer && decision.result
              ? {
                  ...answer,
                  elapsedMs: decision.result.elapsedMs,
                  inputTokens: decision.result.inputTokens,
                  outputTokens: decision.result.outputTokens,
                }
              : undefined,
        }),
        updatedAt: Date.now(),
      };
      if (usageSnapshot.jev && decision.result) {
        usageSnapshot.jev.lastDecision = Object.entries(
          decision.result.answers,
        ).map(([question, choice]) => ({
          question,
          choice: choice.choice,
          confidence: choice.confidence,
          probabilities: Object.entries(choice.probabilities)
            .sort((first, second) => second[1] - first[1])
            .slice(0, 3)
            .map(([option, probability]) => ({ option, probability })),
        }));
      }
      session.run.usage = usageSnapshot;
      queueRunReportSave(session.run);
      emitUsage();
    }
    const confidence = answer
      ? ` (${Math.round(answer.confidence * 100)}%, ${decision.result!.elapsedMs} ms)`
      : "";
    appendLog(
      decision.kind === "fallback" ? "warning" : "info",
      `Jev ${outcome}: ${decision.operation}${decision.action?.elementId ? ` ${decision.action.elementId}` : ""}${confidence}. ${decision.reason}`,
    );
    if (decision.result) {
      if (decision.result.ignoredAnswers?.length) {
        appendLog(
          "info",
          `Jev ignored invalid unused answers: ${decision.result.ignoredAnswers.join(", ")}. The selected operation and required answers were validated.`,
        );
      }
      const distributions = Object.entries(decision.result.answers)
        .map(
          ([name, choice]) =>
            `${name}: ${choice.choice} (${Math.round(choice.confidence * 100)}%); ${Object.entries(
              choice.probabilities,
            )
              .sort((first, second) => second[1] - first[1])
              .slice(0, 3)
              .map(
                ([option, probability]) =>
                  `${option}=${probability.toFixed(2)}`,
              )
              .join(", ")}`,
        )
        .join(" | ");
      appendLog("info", `Jev decision details: ${distributions}`);
    }
  }

  async function handlePlannedActions(
    modelResponse: AgentModelResponse,
    actions: AgentAction[],
    completedInputActions: Set<string>,
    taskId: string,
    observation: PageObservation,
  ): Promise<ActionLoopResult> {
    const messages: string[] = [];
    const completedActions: string[] = [];
    let lastObservation: PageObservation | undefined;

    if (
      actions.some((action) => action.type === "done") &&
      actions.length !== 1
    ) {
      return {
        ok: false,
        recoverable: true,
        message:
          "Completion was rejected because done must be the only action in its batch. Re-observe and propose done by itself after all work is complete.",
        shouldStop: false,
        completedActions,
        failedAction: "done was batched with another action",
      };
    }

    if (
      actions.length > 1 &&
      actions.every((action) => action.type === "open_tab")
    ) {
      const session = runningSession;
      if (!session || session.taskId !== taskId) {
        return {
          ok: true,
          message: "Stopped by user.",
          shouldStop: true,
          completedActions,
        };
      }
      const batchResult = await openTrackedTabsInParallel(session, actions);
      for (let index = 0; index < batchResult.results.length; index += 1) {
        const entry = batchResult.results[index];
        if (entry.ok) {
          completedActions.push(
            formatCompletedAction(index, actions[index], entry.message, "done"),
          );
          recordActionEvidence(
            session,
            actions[index],
            entry.message,
            undefined,
          );
        }
      }
      return {
        ok: batchResult.ok,
        recoverable: batchResult.recoverable,
        message: batchResult.message,
        shouldStop: isStopped(taskId),
        completedActions,
        lastObservation: batchResult.lastObservation,
      };
    }

    for (let index = 0; index < actions.length; index += 1) {
      if (isStopped(taskId)) {
        return {
          ok: true,
          message: messages.join(" ") || "Stopped by user.",
          shouldStop: true,
          completedActions,
          lastObservation,
        };
      }

      let action = actions[index];
      const session = runningSession;
      if (!session || session.taskId !== taskId) {
        return {
          ok: true,
          message: messages.join(" ") || "Stopped by user.",
          shouldStop: true,
          completedActions,
          lastObservation,
        };
      }

      if (
        [
          "click",
          "multi_click",
          "drag",
          "multi_drag",
          "fill",
          "type",
          "select",
          "press_key",
          "hover",
          "click_at",
          "scroll",
          "navigate",
        ].includes(action.type)
      ) {
        const guarded = guardObservedAction(
          action,
          lastObservation || observation,
        );
        if (!guarded)
          return {
            ok: false,
            recoverable: true,
            message:
              "The action could not be bound to the observed page. Re-observe before acting.",
            shouldStop: false,
            completedActions,
            lastObservation,
          };
        action = guarded;
      }
      const duplicateInputAction = getDuplicateInputAction(
        action,
        completedInputActions,
        session.activeTabAlias,
      );
      if (duplicateInputAction) {
        messages.push(
          formatActionResult(
            index,
            actions.length,
            duplicateInputAction.message,
          ),
        );
        completedActions.push(
          formatCompletedAction(
            index,
            action,
            duplicateInputAction.message,
            "skipped",
          ),
        );
        continue;
      }

      const target = (lastObservation || observation).elements.find(
        (element) => element.id === action.elementId,
      );
      const isLastInteraction = !needsAutomaticDomSettlement(
        actions.slice(index + 1),
      );
      appendStepLog(session, action, target);
      const result = await handleSingleAction(
        taskId,
        modelResponse,
        action,
        isLastInteraction,
      );
      messages.push(formatActionResult(index, actions.length, result.message));
      if (result.lastObservation) {
        lastObservation = result.lastObservation;
      }

      if (result.ok) {
        const latestSession = runningSession;
        rememberCompletedInputAction(
          action,
          completedInputActions,
          latestSession?.activeTabAlias || session.activeTabAlias,
        );
        completedActions.push(
          formatCompletedAction(index, action, result.message, "done"),
        );
        if (
          latestSession?.taskId === taskId &&
          action.type !== "done" &&
          action.type !== "ask_user"
        ) {
          if (action.type !== "inspect_screenshot") {
            recordActionEvidence(latestSession, action, result.message, target);
          }
        }
      }

      if (result.shouldStop || !result.ok) {
        if (result.recoverable && index < actions.length - 1) {
          messages.push(
            "Skipped the remaining batch actions and will re-observe the page.",
          );
        }
        return {
          ...result,
          message: messages.join(" "),
          completedActions,
          failedAction: result.ok
            ? undefined
            : formatActionFailure(index, action, result.message),
          lastObservation,
        };
      }

      if (shouldHaltBatchAfterAction(action)) {
        if (index < actions.length - 1) {
          messages.push(
            "Paused the remaining batch until the next page observation.",
          );
        }
        break;
      }

      if (index < actions.length - 1) {
        await sleep(getInterActionDelay(action));
      }
    }

    return {
      ok: true,
      message: messages.join(" "),
      shouldStop: false,
      completedActions,
      lastObservation,
    };
  }

  async function handleSingleAction(
    taskId: string,
    modelResponse: AgentModelResponse,
    action: AgentAction,
    trackResponse: boolean,
  ): Promise<ActionLoopResult> {
    const session = runningSession;
    if (!session || session.taskId !== taskId) {
      return {
        ok: true,
        message: "Stopped by user.",
        shouldStop: true,
        completedActions: [],
      };
    }

    if (action.type === "done") {
      const finalReport =
        action.text || modelResponse.thought_summary || "Done.";
      const ledgerIssues = getCompletionLedgerIssues(
        session.run,
        action.outcome,
      );
      if (ledgerIssues.length) {
        return {
          ok: false,
          recoverable: true,
          message: `Completion rejected: ${ledgerIssues.join(" ")}`,
          shouldStop: false,
          completedActions: [],
        };
      }

      const observation = await observePage(session.activeTabId);
      updateTrackedTabFromObservation(
        session,
        session.activeTabId,
        observation,
      );
      recordObservationEvidence(session, observation);
      const validation = await validateCompletionWithModel(
        session,
        observation,
        finalReport,
      );
      if (validation.unavailable) {
        const report = `${finalReport}\n\nUnverified: the final completion check returned unusable output twice (${validation.message}). Review the page before relying on this result.`;
        finishRun(
          session,
          "blocked",
          "The final completion check was unavailable.",
          report,
        );
        appendChatMessage("assistant", report, "answer", session.taskId);
        return {
          ok: false,
          recoverable: false,
          message:
            "Stopped: the final completion check was unavailable, so the proposed report is shown in Chat as unverified.",
          shouldStop: true,
          completedActions: [],
          lastObservation: observation,
        };
      }
      if (!validation.accepted) {
        return {
          ok: false,
          recoverable: true,
          message: `Completion rejected by final validation: ${validation.message}`,
          shouldStop: false,
          completedActions: [],
          lastObservation: observation,
        };
      }

      finishRun(
        session,
        action.outcome === "partial" ? "partial" : "completed",
        undefined,
        finalReport,
      );
      appendChatMessage("assistant", finalReport, "answer", session.taskId);
      return {
        ok: true,
        message: "Task completed. The final response is available in Chat.",
        shouldStop: true,
        completedActions: [],
        lastObservation: observation,
      };
    }

    if (action.type === "ask_user") {
      const message =
        action.text ||
        modelResponse.thought_summary ||
        "The agent needs input from you.";
      const refused = session.refusedQuestions || 0;
      if (session.settings.autonomous && refused < MAX_REFUSED_QUESTIONS) {
        session.refusedQuestions = refused + 1;
        return {
          ok: false,
          recoverable: true,
          message: `Autonomous mode: the question was not shown to the user (${message}). Decide with the information you have and continue. If only the user can supply it, mark that requirement blocked with a reason and return done with outcome=partial.`,
          shouldStop: false,
          completedActions: [],
        };
      }
      finishRun(session, "blocked", message, message);
      pendingChatContinuation = {
        instruction: session.instruction,
        question: message,
      };
      appendChatMessage("assistant", message, "question", session.taskId, {
        suggestions: action.suggestions,
      });
      return {
        ok: true,
        message: "The agent is waiting for a response in Chat.",
        shouldStop: true,
        completedActions: [],
      };
    }

    session.refusedQuestions = 0;
    assertOwnedTabId(session, session.activeTabId);

    if (action.type === "list_downloads") {
      const result = await listDownloads(action.maxItems);
      return {
        ok: result.ok,
        message: result.message,
        shouldStop: false,
        recoverable: result.recoverable,
        completedActions: [],
      };
    }

    if (action.type === "read_page") {
      const document = await readPageDocument(session.activeTabId);
      session.pendingDocument = document;
      recordDocumentEvidence(session, document);
      return {
        ok: true,
        message: `Read the full page document for ${document.title || document.url}.`,
        shouldStop: false,
        completedActions: [],
      };
    }

    if (action.type === "inspect_screenshot") {
      const result = await captureScreenshotForSession(session);
      return {
        ok: result.ok,
        message: result.message,
        shouldStop: false,
        recoverable: result.recoverable,
        completedActions: [],
      };
    }

    if (action.type === "wait_for") {
      const result = await waitForCondition(session, action, taskId);
      return {
        ok: result.ok,
        message: result.message,
        shouldStop: isStopped(taskId),
        recoverable: result.recoverable,
        completedActions: [],
        lastObservation: result.observation,
      };
    }

    if (action.type === "summarize_page") {
      const result = await summarizeCurrentPage(session, action.text);
      return {
        ok: result.ok,
        message: result.message,
        shouldStop: false,
        recoverable: result.recoverable,
        completedActions: [],
        lastObservation: result.observation,
      };
    }

    if (action.type === "summarize_pdf") {
      const result = await summarizePdf(session, action);
      return {
        ok: result.ok,
        message: result.message,
        shouldStop: false,
        recoverable: result.recoverable,
        completedActions: [],
        lastObservation: result.observation,
      };
    }

    if (action.type === "run_parallel") {
      const result = await executeRunParallel(session, action, taskId);
      return {
        ok: result.ok,
        message: result.message,
        shouldStop: isStopped(taskId),
        recoverable: result.recoverable,
        completedActions: [],
      };
    }

    if (isTabManagementAction(action)) {
      const result = await handleTabManagementAction(session, action);
      return {
        ok: result.ok,
        message: result.message,
        shouldStop: false,
        recoverable: result.recoverable,
        completedActions: [],
        lastObservation: result.observation,
      };
    }

    if (action.type === "go_back") {
      const result = await goBackInTab(session.activeTabId);
      return {
        ok: result.ok,
        message: result.message,
        shouldStop: false,
        recoverable: result.recoverable,
        completedActions: [],
        lastObservation: result.observation,
      };
    }

    const result = await executeAction(
      session.activeTabId,
      action,
      trackResponse,
    );
    if (action.type === "extract" && result.ok && result.data) {
      const extracted = result.data as ExtractedPageData;
      session.run.extractedData = [
        ...(session.run.extractedData || []),
        extracted,
      ].slice(-10);
      session.run.updatedAt = Date.now();
      await persistRunReport(session.run);
    }
    return {
      ok: result.ok,
      message: result.message,
      shouldStop: false,
      recoverable: result.recoverable,
      completedActions: [],
      lastObservation: result.observation,
    };
  }

  async function observePage(tabId: number): Promise<PageObservation> {
    const message = {
      type: "CONTENT_OBSERVE" as const,
      observationTokenLimit: normalizePositiveInteger(
        runningSession?.settings.observationTokenLimit,
        DEFAULT_SETTINGS.observationTokenLimit!,
      ),
    };
    const observe = async () =>
      addEmbeddedFrames(
        tabId,
        await sendTabMessage<PageObservation>(tabId, message),
        message.observationTokenLimit,
      );
    try {
      return await observe();
    } catch (firstError) {
      if (isPageTimeout(firstError)) throw firstError;
      try {
        await tryInjectContentScript(tabId);
        await sleep(250);
        return await observe();
      } catch {
        throw new Error(
          `Could not read this page. It may be a browser page, protected store page, PDF, or missing host permission. ${getErrorMessage(
            firstError,
          )}`,
        );
      }
    }
  }

  async function readPageDocument(tabId: number): Promise<FullPageDocument> {
    const read = async () =>
      addFrameDocuments(
        tabId,
        await sendTabMessage<FullPageDocument>(tabId, {
          type: "CONTENT_READ_PAGE",
        }),
      );
    try {
      return await read();
    } catch (firstError) {
      if (isPageTimeout(firstError)) throw firstError;
      try {
        await tryInjectContentScript(tabId);
        await sleep(250);
        return await read();
      } catch {
        throw new Error(
          `Could not read the full page document. ${getErrorMessage(firstError)}`,
        );
      }
    }
  }

  // Returns true when a screenshot was queued for the next model request.
  async function attachScreenshotWhenStuck(
    session: RunningSession,
    failed: boolean,
  ): Promise<boolean> {
    if (!failed) {
      session.consecutiveFailedSteps = 0;
      return false;
    }
    session.consecutiveFailedSteps += 1;
    if (
      session.consecutiveFailedSteps < STUCK_STEPS_BEFORE_SCREENSHOT ||
      session.stopped ||
      session.visionDisabled ||
      session.pendingScreenshot ||
      session.autoScreenshots >= MAX_AUTO_SCREENSHOTS_PER_RUN
    ) {
      return false;
    }
    session.consecutiveFailedSteps = 0;
    session.autoScreenshots += 1;
    const prefix = `Stuck after ${STUCK_STEPS_BEFORE_SCREENSHOT} failed steps (automatic screenshot ${session.autoScreenshots} of ${MAX_AUTO_SCREENSHOTS_PER_RUN}).`;
    try {
      const result = await captureScreenshotForSession(session);
      appendLog(
        result.ok ? "info" : "warning",
        result.ok
          ? `${prefix} ${result.message}`
          : `${prefix} No screenshot was sent: ${result.message}`,
      );
      return result.ok;
    } catch (error) {
      appendLog(
        "warning",
        `${prefix} No screenshot was sent: ${getErrorMessage(error)}`,
      );
      return false;
    }
  }

  async function captureScreenshotForSession(
    session: RunningSession,
  ): Promise<{ ok: boolean; message: string; recoverable?: boolean }> {
    if (session.visionDisabled) {
      return {
        ok: false,
        recoverable: true,
        message:
          "Visual inspection is disabled because the configured model rejected screenshot input earlier in this run.",
      };
    }
    if (session.windowId === undefined) {
      return {
        ok: false,
        recoverable: true,
        message: "The agent window is not available for screenshot capture.",
      };
    }

    assertOwnedTabId(session, session.activeTabId);
    const [visibleTab] = await chrome.tabs.query({
      active: true,
      windowId: session.windowId,
    });
    if (
      !isVisibleOwnedTab(
        session.tabs.map((tab) => tab.tabId),
        session.activeTabId,
        visibleTab?.id,
      )
    ) {
      return {
        ok: false,
        recoverable: true,
        message:
          "Screenshot capture was refused because the visible tab is not the active agent-owned tab. Use switch_tab to activate the tracked tab, then retry.",
      };
    }

    const trackedTab = findTrackedTab(session);
    try {
      const dataUrl = await captureAndResizeVisibleTab(session.windowId);
      session.pendingScreenshot = {
        dataUrl,
        tabAlias: session.activeTabAlias,
        url: visibleTab.url || trackedTab?.url,
        title: visibleTab.title || trackedTab?.title,
      };
      return {
        ok: true,
        message: `Captured a one-shot screenshot of ${session.activeTabAlias} for visual inspection on the next step.`,
      };
    } catch (error) {
      return {
        ok: false,
        recoverable: true,
        message: `Could not capture the active agent tab. ${getErrorMessage(error)}`,
      };
    }
  }

  async function waitForCondition(
    session: RunningSession,
    action: AgentAction,
    taskId: string,
  ): Promise<ContentActionResult> {
    const condition = action.waitCondition;
    if (!condition) {
      return {
        ok: false,
        recoverable: true,
        message: "wait_for requires waitCondition.",
      };
    }
    if (
      (condition === "text_present" || condition === "text_absent") &&
      !action.text?.trim()
    ) {
      return {
        ok: false,
        recoverable: true,
        message: `${condition} requires text.`,
      };
    }
    if (
      (condition === "element_hidden" || condition === "element_enabled") &&
      !action.elementId
    ) {
      return {
        ok: false,
        recoverable: true,
        message: `${condition} requires elementId.`,
      };
    }

    const timeoutMs = Math.min(
      Math.max(action.timeoutMs || DEFAULT_WAIT_TIMEOUT_MS, 250),
      MAX_WAIT_TIMEOUT_MS,
    );
    const tabBefore = await getTabSafely(session.activeTabId);
    const baselineUrl = action.url || tabBefore?.url;
    const startedAt = Date.now();
    let previousSignature: string | undefined;
    let stableSamples = 0;

    while (Date.now() - startedAt < timeoutMs) {
      if (isStopped(taskId)) {
        return { ok: true, message: "Wait stopped by user." };
      }

      const check = await checkWaitConditionSafely(session.activeTabId, {
        condition,
        text: action.text,
        elementId: action.elementId,
        baselineUrl,
      });
      if (check) {
        let matched = check.matched;
        if (condition === "dom_stable") {
          const progress = advanceDomStability(
            previousSignature,
            stableSamples,
            check.signature,
            check.readyState,
            DOM_STABLE_SAMPLE_COUNT,
          );
          stableSamples = progress.stableSamples;
          previousSignature = progress.signature;
          matched = progress.matched;
        }

        if (matched) {
          const observation = await observePageSafely(session.activeTabId);
          return {
            ok: true,
            message: `Wait condition ${condition} was met after ${Date.now() - startedAt}ms.`,
            observation,
          };
        }
      }

      await sleep(WAIT_POLL_INTERVAL_MS);
    }

    return {
      ok: false,
      recoverable: true,
      message: `Timed out after ${timeoutMs}ms waiting for ${condition}.`,
      observation: await observePageSafely(session.activeTabId),
    };
  }

  // Waits until the page is ready for the next observation after a batch of actions.
  async function settleAfterActions(
    session: RunningSession,
    actions: AgentAction[],
    taskId: string,
  ): Promise<void> {
    const isInteraction = needsAutomaticDomSettlement(actions);
    if (!isInteraction && !actions.some(isNavigationLikeAction)) {
      // Reading leaves the page unchanged. When wait_for matches, the rest of the page
      // may still be rendering.
      if (actions.some((action) => action.type === "wait_for")) {
        await sleep(POST_WAIT_DELAY_MS);
      }
      return;
    }

    // A frame from another site changes without any trace in the page around it.
    const lastInteraction = actions
      .slice()
      .reverse()
      .find((action) => needsAutomaticDomSettlement([action]));
    const frameId = lastInteraction ? getActionFrameId(lastInteraction) : 0;
    const settlement = await waitForDomSettlement(
      () =>
        readSettlementSample(
          session.activeTabId,
          isInteraction ? "interaction" : "navigation",
          frameId,
        ),
      sleep,
      () => isStopped(taskId),
      isInteraction ? {} : NAVIGATION_SETTLEMENT_OPTIONS,
    );
    if (isInteraction && !settlement.settled && !settlement.cancelled) {
      appendLog(
        "warning",
        "The page kept changing during the automatic interaction wait. Continuing with a fresh observation; use wait_for when the task has a specific completion signal.",
      );
    }
  }

  async function readSettlementSample(
    tabId: number,
    settlingAfter: SettlingAfter,
    frameId = 0,
  ): Promise<DomSettlementSample | undefined> {
    const check = await checkWaitConditionSafely(
      tabId,
      {
        condition: "dom_stable",
        settlingAfter,
      },
      frameId,
    );
    if (!check) {
      return undefined;
    }

    let evidence = check.settlement?.evidence;
    // The old page can look finished while the browser is already loading the next one.
    if (evidence && (await getTabSafely(tabId))?.status === "loading") {
      evidence = undefined;
    }
    return {
      signature: check.signature,
      readyState: check.readyState,
      evidence,
      completedRequests: check.settlement?.completedRequests,
    };
  }

  async function checkWaitConditionSafely(
    tabId: number,
    request: Parameters<typeof sendWaitCheck>[1],
    frameId = 0,
  ): Promise<ContentWaitCheckResult | undefined> {
    if (request.elementId) {
      const target = parseElementId(request.elementId);
      frameId = target.frameId;
      request = { ...request, elementId: target.elementId };
    }
    let check: ContentWaitCheckResult | undefined;
    try {
      check = await sendWaitCheck(tabId, request, frameId);
    } catch (error) {
      if (isPageTimeout(error)) return undefined;
      try {
        await tryInjectContentScript(tabId, frameId);
        check = await sendWaitCheck(tabId, request, frameId);
      } catch {
        // The action may have closed its frame.
        return frameId === 0 || request.elementId
          ? undefined
          : checkWaitConditionSafely(tabId, request);
      }
    }

    const { condition } = request;
    const undecided =
      (condition === "text_present" && !check.matched) ||
      (condition === "text_absent" && check.matched);
    if (!undecided) return check;
    const frameChecks = await Promise.all(
      (await listEmbeddedFrames(tabId)).map((frame) =>
        sendWaitCheck(tabId, request, frame.frameId).catch(() => undefined),
      ),
    );
    const found = frameChecks.some(
      (entry) => entry && entry.matched === (condition === "text_present"),
    );
    return found ? { ...check, matched: condition === "text_present" } : check;
  }

  function sendWaitCheck(
    tabId: number,
    request: ContentWaitCheckRequest,
    frameId = 0,
  ): Promise<ContentWaitCheckResult> {
    return sendTabMessage<ContentWaitCheckResult>(
      tabId,
      {
        type: "CONTENT_CHECK_WAIT",
        request,
      },
      frameId,
    );
  }

  function createRunningSession(
    taskId: string,
    task: string,
    instruction: string,
    tab: chrome.tabs.Tab,
    usage: AgentUsageSnapshot,
    runPersistenceEnabled: boolean,
    abortSignal: AbortSignal,
    settings: AgentSettings,
  ): RunningSession {
    if (typeof tab.id !== "number") {
      throw new Error("The active tab does not have an id.");
    }

    const now = Date.now();
    const initialTab: AgentTabState = {
      alias: "tab-1",
      tabId: tab.id,
      windowId: tab.windowId,
      origin: "seed",
      title: tab.title,
      url: tab.url,
      active: true,
      createdAt: now,
    };

    return {
      taskId,
      settings,
      instruction,
      activeTabId: tab.id,
      activeTabAlias: initialTab.alias,
      windowId: tab.windowId,
      tabGroupQueue: Promise.resolve(),
      tabs: [initialTab],
      run: {
        id: taskId,
        task,
        status: "running",
        startUrl: tab.url || "",
        startTitle: tab.title,
        requirements: [],
        evidence: [],
        findings: [],
        usage,
        startedAt: now,
        updatedAt: now,
      },
      nextTabNumber: 2,
      consecutiveFailedSteps: 0,
      autoScreenshots: 0,
      stopped: false,
      runPersistenceEnabled,
      abortSignal,
      parallelWorkers: [],
    };
  }

  // The agent may only touch tabs it seeded or opened; everything else stays the user's.
  async function adoptTabOpenedByAgent(tab: chrome.tabs.Tab): Promise<void> {
    const session = runningSession;
    if (!session || session.stopped || typeof tab.id !== "number") {
      return;
    }

    const opener = session.tabs.find(
      (trackedTab) => trackedTab.tabId === tab.openerTabId,
    );
    if (!opener) {
      return;
    }

    if (session.tabs.length >= MAX_TRACKED_TABS) {
      appendLog(
        "warning",
        `${opener.alias} opened a tab, but the agent already owns ${MAX_TRACKED_TABS} tabs. The new tab stays outside the agent tab group.`,
      );
      return;
    }

    const movedTab = await moveTabIntoSessionWindow(session, tab);
    if (!movedTab) {
      appendLog(
        "warning",
        `${opener.alias} opened a tab that could not join the agent tab group. The agent cannot use it.`,
      );
      return;
    }

    const trackedTab = addTrackedTab(session, movedTab, "popup");
    if (!(await ensureSessionTabGroup(session, [trackedTab.tabId]))) {
      session.tabs = session.tabs.filter(
        (existingTab) => existingTab.tabId !== trackedTab.tabId,
      );
      appendLog(
        "warning",
        `${opener.alias} opened a tab that could not join the agent tab group. The agent cannot use it.`,
      );
      return;
    }

    appendLog("info", `Adopted ${trackedTab.alias} opened by ${opener.alias}.`);
  }

  function addTrackedTab(
    session: RunningSession,
    tab: chrome.tabs.Tab,
    origin: AgentTabOrigin,
  ): AgentTabState {
    const trackedTab: AgentTabState = {
      alias: `tab-${session.nextTabNumber}`,
      tabId: tab.id as number,
      windowId: tab.windowId,
      origin,
      title: tab.title,
      url: tab.url,
      active: false,
      createdAt: Date.now(),
    };

    session.nextTabNumber += 1;
    session.tabs = [...session.tabs, trackedTab];
    return trackedTab;
  }

  function ensureSessionTabGroup(
    session: RunningSession,
    requestedTabIds: number[],
  ): Promise<boolean> {
    const operation = session.tabGroupQueue.then(() =>
      addTabsToSessionGroup(session, requestedTabIds),
    );
    session.tabGroupQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async function addTabsToSessionGroup(
    session: RunningSession,
    requestedTabIds: number[],
  ): Promise<boolean> {
    const tabIds = getTabIdsForGrouping(
      session.tabs.map((tab) => tab.tabId),
      requestedTabIds,
      session.tabGroupId,
    );
    if (!chrome.tabs.group || tabIds.length === 0) {
      return false;
    }

    try {
      const groupId =
        session.tabGroupId === undefined
          ? await chrome.tabs.group({
              tabIds,
              createProperties: { windowId: session.windowId },
            })
          : await chrome.tabs.group({ tabIds, groupId: session.tabGroupId });

      if (session.tabGroupId === undefined) {
        session.tabGroupId = groupId;
        try {
          await chrome.tabGroups?.update(groupId, {
            title: AGENT_TAB_GROUP_TITLE,
            color: AGENT_TAB_GROUP_COLOR,
          });
        } catch (error) {
          console.warn(
            "[BYOK Agent] Could not label the agent tab group.",
            error,
          );
        }
      }

      return true;
    } catch (error) {
      console.warn(
        "[BYOK Agent] Could not add a tab to the agent tab group.",
        error,
      );
      return false;
    }
  }

  async function moveTabIntoSessionWindow(
    session: RunningSession,
    tab: chrome.tabs.Tab,
  ): Promise<chrome.tabs.Tab | undefined> {
    if (typeof tab.id !== "number") {
      return undefined;
    }

    if (session.windowId === undefined || tab.windowId === session.windowId) {
      return tab;
    }

    try {
      const moved = await chrome.tabs.move(tab.id, {
        windowId: session.windowId,
        index: -1,
      });
      return Array.isArray(moved) ? moved[0] : moved;
    } catch (error) {
      console.warn(
        "[BYOK Agent] Could not move an agent-opened tab into the session window.",
        error,
      );
      return undefined;
    }
  }

  function assertOwnedTabId(session: RunningSession, tabId: number): void {
    if (!session.tabs.some((tab) => tab.tabId === tabId)) {
      throw new Error(
        `Tab ${tabId} is not owned by the current agent run. The agent may only use tabs it opened.`,
      );
    }
  }

  async function refreshTrackedTabs(session: RunningSession): Promise<void> {
    const refreshedTabs: AgentTabState[] = [];
    const releasedTabs: AgentTabState[] = [];
    for (const trackedTab of session.tabs) {
      const tab = await getTabSafely(trackedTab.tabId);
      if (!tab?.id) {
        continue;
      }

      if (hasLeftSession(session, tab)) {
        releasedTabs.push(trackedTab);
        continue;
      }

      refreshedTabs.push({
        ...trackedTab,
        tabId: tab.id,
        windowId: tab.windowId,
        title: tab.title,
        url: tab.url,
        active: tab.id === session.activeTabId,
      });
    }

    session.tabs = refreshedTabs;
    for (const releasedTab of releasedTabs) {
      appendLog(
        "warning",
        `${releasedTab.alias} left the agent tab group or the task window and is no longer accessible to the agent.`,
      );
    }

    if (session.tabs.length === 0) {
      stopCurrentTask(
        "Every agent-owned tab was closed or removed from the agent tab group or the task window.",
      );
      return;
    }

    if (!session.tabs.some((tab) => tab.tabId === session.activeTabId)) {
      setActiveTrackedTab(session, session.tabs[0]);
    }
  }

  function hasLeftSession(
    session: RunningSession,
    tab: chrome.tabs.Tab,
  ): boolean {
    // The panel of another window cannot show or approve what this task does.
    if (session.windowId !== undefined && tab.windowId !== session.windowId) {
      return true;
    }
    if (session.tabGroupId === undefined || typeof tab.groupId !== "number") {
      return false;
    }

    return tab.groupId !== session.tabGroupId;
  }

  function updateTrackedTabFromObservation(
    session: RunningSession,
    tabId: number,
    observation: PageObservation,
  ): void {
    session.tabs = session.tabs.map((tab) =>
      tab.tabId === tabId
        ? {
            ...tab,
            title: observation.title || tab.title,
            url: observation.url || tab.url,
            active: true,
            lastObservedAt: Date.now(),
          }
        : { ...tab, active: false },
    );
  }

  function getPromptTabs(session: RunningSession): PromptTabInfo[] {
    return session.tabs.map((tab) => ({
      alias: tab.alias,
      title: tab.title,
      url: tab.url,
      active:
        tab.tabId === session.activeTabId ||
        tab.alias === session.activeTabAlias,
    }));
  }

  function setActiveTrackedTab(
    session: RunningSession,
    tab: AgentTabState,
  ): void {
    session.activeTabId = tab.tabId;
    session.activeTabAlias = tab.alias;
    session.tabs = session.tabs.map((trackedTab) => ({
      ...trackedTab,
      active: trackedTab.tabId === tab.tabId,
    }));
  }

  function findTrackedTab(
    session: RunningSession,
    tabAlias?: string,
  ): AgentTabState | undefined {
    if (!tabAlias?.trim()) {
      return session.tabs.find((tab) => tab.tabId === session.activeTabId);
    }

    const normalizedAlias = tabAlias.trim().toLowerCase();
    return session.tabs.find(
      (tab) => tab.alias.toLowerCase() === normalizedAlias,
    );
  }

  function isTabManagementAction(action: AgentAction): boolean {
    return (
      action.type === "open_tab" ||
      action.type === "switch_tab" ||
      action.type === "close_tab" ||
      action.type === "reload" ||
      action.type === "go_forward"
    );
  }

  async function handleTabManagementAction(
    session: RunningSession,
    action: AgentAction,
  ): Promise<ContentActionResult> {
    if (action.type === "open_tab") {
      return openTrackedTab(session, action.url);
    }

    if (action.type === "switch_tab") {
      return switchTrackedTab(session, action.tabAlias);
    }

    if (action.type === "close_tab") {
      return closeTrackedTab(session, action.tabAlias);
    }

    if (action.type === "reload") {
      return reloadTrackedTab(session, action.tabAlias);
    }

    if (action.type === "go_forward") {
      return goForwardInTrackedTab(session);
    }

    return {
      ok: false,
      message: `Unsupported tab action: ${action.type}`,
    };
  }

  async function openTrackedTab(
    session: RunningSession,
    url?: string,
  ): Promise<ContentActionResult> {
    if (!url) {
      return {
        ok: false,
        recoverable: true,
        message: "open_tab requires a url.",
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(url, findTrackedTab(session)?.url);
    } catch {
      return {
        ok: false,
        recoverable: true,
        message: "open_tab URL is invalid.",
      };
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        recoverable: true,
        message: "open_tab only supports http(s) URLs.",
      };
    }

    const activeTab = findTrackedTab(session);
    if (session.tabs.length >= MAX_TRACKED_TABS) {
      return {
        ok: false,
        recoverable: true,
        message: `The agent already owns ${session.tabs.length} tabs (limit ${MAX_TRACKED_TABS}). Close one with close_tab before opening another.`,
      };
    }

    const tab = await chrome.tabs.create({
      url: parsed.toString(),
      active: true,
      windowId: session.windowId ?? activeTab?.windowId,
    });

    if (typeof tab.id !== "number") {
      return {
        ok: false,
        recoverable: true,
        message: "Opened a tab, but Chrome did not return a tab id.",
      };
    }

    const trackedTab = addTrackedTab(
      session,
      { ...tab, url: tab.url || parsed.toString() },
      "agent",
    );
    if (!(await ensureSessionTabGroup(session, [trackedTab.tabId]))) {
      session.tabs = session.tabs.filter(
        (existingTab) => existingTab.tabId !== trackedTab.tabId,
      );
      try {
        await chrome.tabs.remove(trackedTab.tabId);
      } catch {
        // The new tab may already have been closed by the browser or user.
      }
      return {
        ok: false,
        recoverable: true,
        message:
          "Could not create the agent tab group, so the new tab was closed.",
      };
    }
    setActiveTrackedTab(session, trackedTab);
    await waitForTabToSettle(trackedTab.tabId);

    return {
      ok: true,
      message: `Opened ${trackedTab.alias} in the agent tab group: ${parsed.toString()}.`,
      observation: await observePageSafely(trackedTab.tabId),
    };
  }

  async function switchTrackedTab(
    session: RunningSession,
    tabAlias?: string,
  ): Promise<ContentActionResult> {
    const trackedTab = findTrackedTab(session, tabAlias);
    if (!trackedTab) {
      return {
        ok: false,
        recoverable: true,
        message: `Could not find tracked tab alias "${tabAlias || ""}". Use one of: ${session.tabs.map((tab) => tab.alias).join(", ")}.`,
      };
    }

    await chrome.tabs.update(trackedTab.tabId, { active: true });
    await focusTaskWindow(trackedTab.windowId);
    setActiveTrackedTab(session, trackedTab);
    await waitForTabToSettle(trackedTab.tabId);

    return {
      ok: true,
      message: `Switched to ${trackedTab.alias}.`,
      observation: await observePageSafely(trackedTab.tabId),
    };
  }

  // With tasks in several windows, each focus change would interrupt the others.
  async function focusTaskWindow(
    tabWindowId: number | undefined,
  ): Promise<void> {
    if (
      tabWindowId === undefined ||
      getOtherAgents().some((agent) => agent.isBusy())
    )
      return;
    await chrome.windows.update(tabWindowId, { focused: true });
  }

  async function closeTrackedTab(
    session: RunningSession,
    tabAlias?: string,
  ): Promise<ContentActionResult> {
    const trackedTab = findTrackedTab(session, tabAlias);
    if (!trackedTab) {
      return {
        ok: false,
        recoverable: true,
        message: `Could not find tracked tab alias "${tabAlias || ""}". Use one of: ${session.tabs.map((tab) => tab.alias).join(", ")}.`,
      };
    }

    const remainingTabs = session.tabs.filter(
      (tab) => tab.tabId !== trackedTab.tabId,
    );
    if (remainingTabs.length === 0) {
      return {
        ok: false,
        recoverable: true,
        message:
          "Refusing to close the only tracked tab. Open or switch to another tracked tab first.",
      };
    }

    const fallbackTab =
      remainingTabs.find((tab) => tab.tabId === session.activeTabId) ||
      remainingTabs[0];
    session.tabs = remainingTabs;
    setActiveTrackedTab(session, fallbackTab);
    await chrome.tabs.remove(trackedTab.tabId);
    await chrome.tabs.update(fallbackTab.tabId, { active: true });
    await focusTaskWindow(fallbackTab.windowId);

    return {
      ok: true,
      message: `Closed ${trackedTab.alias}. Active tab is now ${fallbackTab.alias}.`,
      observation: await observePageSafely(fallbackTab.tabId),
    };
  }

  async function reloadTrackedTab(
    session: RunningSession,
    tabAlias?: string,
  ): Promise<ContentActionResult> {
    const trackedTab = findTrackedTab(session, tabAlias);
    if (!trackedTab) {
      return {
        ok: false,
        recoverable: true,
        message: `Could not find tracked tab alias "${tabAlias || ""}". Use one of: ${session.tabs.map((tab) => tab.alias).join(", ")}.`,
      };
    }

    await chrome.tabs.reload(trackedTab.tabId);
    await waitForTabToSettle(trackedTab.tabId);
    if (trackedTab.tabId !== session.activeTabId) {
      await switchTrackedTab(session, trackedTab.alias);
    }

    return {
      ok: true,
      message: `Reloaded ${trackedTab.alias}.`,
      observation: await observePageSafely(trackedTab.tabId),
    };
  }

  async function goForwardInTrackedTab(
    session: RunningSession,
  ): Promise<ContentActionResult> {
    const trackedTab = findTrackedTab(session);
    if (!trackedTab) {
      return {
        ok: false,
        recoverable: true,
        message: "No active tracked tab is available for go_forward.",
      };
    }

    const before = await getTabSafely(trackedTab.tabId);
    try {
      await chrome.tabs.goForward(trackedTab.tabId);
    } catch (error) {
      return {
        ok: false,
        recoverable: true,
        message: `Could not go forward. This tab may not have a forward history entry. ${getErrorMessage(error)}`,
      };
    }

    await waitForTabToSettle(trackedTab.tabId, before?.url);
    return {
      ok: true,
      message: `Went forward in ${trackedTab.alias}.`,
      observation: await observePageSafely(trackedTab.tabId),
    };
  }

  async function executeAction(
    tabId: number,
    action: AgentAction,
    trackResponse = false,
  ): Promise<ContentActionResult> {
    const tabBeforeNavigation =
      action.type === "navigate" ? await getTabSafely(tabId) : undefined;
    const frameId = action.type === "navigate" ? 0 : getActionFrameId(action);
    if (frameId === undefined) {
      return {
        ok: false,
        recoverable: true,
        notExecuted: true,
        message:
          "One action cannot combine elements from different embedded frames.",
      };
    }
    const trusted = await prepareTrustedInput(tabId, action, frameId);
    try {
      const result = await sendTabMessage<ContentActionResult>(
        tabId,
        {
          type: "CONTENT_EXECUTE",
          highlight: runningSession?.settings.highlightActions !== false,
          askBeforeSending:
            !runningSession?.settings.autonomous &&
            runningSession?.settings.askBeforeSending !== false,
          action: frameId === 0 ? action : toFrameLocalAction(action),
          trackResponse,
          trusted,
        },
        frameId,
      );
      if (result.matchedElementId) {
        const id =
          frameId === 0
            ? result.matchedElementId
            : toFrameElementId(frameId, result.matchedElementId);
        result.message = `Matched element ID: ${id}. ${result.message}`;
      }
      if (result.trustedInput) {
        try {
          await sendTrustedInput(tabId, result.trustedInput);
        } catch (error) {
          return {
            ok: false,
            recoverable: true,
            message: `Real input failed, and the action may be incomplete. Check the page before repeating it. ${getErrorMessage(error)}`,
            observation: await observePageSafely(tabId),
          };
        }
        await sleep(TRUSTED_INPUT_DELAY_MS);
        return {
          ...result,
          trustedInput: undefined,
          observation: await observePageSafely(tabId),
        };
      }
      if (result.ok && action.type === "navigate") {
        await waitForTabToSettle(tabId, tabBeforeNavigation?.url);
        return {
          ...result,
          observation: await observePageSafely(tabId),
        };
      }
      if (result.observation) {
        // Each content script sees only its own part of the page.
        result.observation =
          frameId === 0
            ? await addEmbeddedFrames(
                tabId,
                result.observation,
                normalizePositiveInteger(
                  runningSession?.settings.observationTokenLimit,
                  DEFAULT_SETTINGS.observationTokenLimit!,
                ),
              )
            : await observePageSafely(tabId);
      }
      return result;
    } catch (error) {
      if (isPageTimeout(error)) {
        return {
          ok: false,
          recoverable: true,
          message: `${formatAction(action)} may have worked, but there was no answer. ${getErrorMessage(error)} Check the current page before repeating it.`,
        };
      }
      if (shouldRecoverFromClosedMessageChannel(action, error)) {
        await waitForTabToSettle(tabId);
        const observation = await observePageSafely(tabId);
        return {
          ok: false,
          recoverable: true,
          observation,
          message: `${formatAction(action)} likely changed the page before the content script could reply. The tab was re-observed; continue from the current page and do not repeat that action unless it is still visibly needed.`,
        };
      }

      throw new Error(
        `Could not execute ${action.type}: ${getErrorMessage(error)}`,
      );
    }
  }

  // Real input needs the visible tab. Frames from other sites report positions the
  // browser cannot use, so they always get simulated input.
  async function prepareTrustedInput(
    tabId: number,
    action: AgentAction,
    frameId: number,
  ): Promise<boolean> {
    const session = runningSession;
    if (
      !session?.settings.trustedInput ||
      session.trustedInputUnavailable ||
      frameId !== 0 ||
      tabId !== session.activeTabId ||
      !["click", "click_at", "hover", "fill", "type", "press_key"].includes(
        action.type,
      )
    ) {
      return false;
    }
    try {
      await attachTrustedInput(tabId, windowId);
      return true;
    } catch (error) {
      session.trustedInputUnavailable = true;
      appendLog(
        "warning",
        `Real mouse and keyboard input is unavailable, so this task continues with simulated input. ${getErrorMessage(error)}`,
      );
      return false;
    }
  }

  async function goBackInTab(tabId: number): Promise<ContentActionResult> {
    const before = await getTabSafely(tabId);

    try {
      await chrome.tabs.goBack(tabId);
    } catch (error) {
      return {
        ok: false,
        recoverable: true,
        message: `Could not go back. This tab may not have a previous history entry. ${getErrorMessage(error)}`,
      };
    }

    await waitForTabToSettle(tabId, before?.url);
    return {
      ok: true,
      message: "Went back to the previous page.",
      observation: await observePageSafely(tabId),
    };
  }

  async function summarizeCurrentPage(
    session: RunningSession,
    instruction?: string,
  ): Promise<ContentActionResult> {
    const observation = await observePage(session.activeTabId);
    const document = await readPageDocument(session.activeTabId);
    const pageText = truncateForSummary(document.markdown || observation.text);
    if (!pageText.trim()) {
      return {
        ok: false,
        recoverable: true,
        observation,
        message: "No readable page text was available to summarize.",
      };
    }

    const summary = await summarizeTextWithModel({
      settings: session.settings,
      title: document.title || observation.title || observation.url,
      sourceLabel: document.url,
      text: pageText,
      instruction:
        instruction || "Summarize this web page clearly and concisely.",
      signal: session.abortSignal,
    });

    recordFinding(session, {
      id: createId("finding"),
      tabAlias: session.activeTabAlias,
      label: observation.title || observation.url,
      url: observation.url,
      text: summary,
      createdAt: Date.now(),
    });

    return {
      ok: true,
      observation,
      message: `Prepared a summary of ${document.title || observation.title || observation.url} for the final response.`,
    };
  }

  async function summarizePdf(
    session: RunningSession,
    action: AgentAction,
  ): Promise<ContentActionResult> {
    const source = await resolvePdfSource(session, action);
    if (!source.ok) {
      return {
        ok: false,
        recoverable: true,
        message: source.message,
      };
    }

    const extraction = await extractPdfText(
      source.bytes,
      session.abortSignal,
      windowId,
    );
    if (!extraction.text.trim()) {
      return {
        ok: false,
        recoverable: true,
        message: `Could not extract readable text from ${source.label}.`,
      };
    }

    const sourceDetails = [
      source.label,
      extraction.pageCount ? `${extraction.pageCount} pages` : "",
      extraction.extractedPages
        ? `${extraction.extractedPages} pages read`
        : "",
      extraction.engine === "fallback" ? "fallback extractor" : "",
    ]
      .filter(Boolean)
      .join(", ");

    const summary = await summarizeTextWithModel({
      settings: session.settings,
      title: source.label,
      sourceLabel: sourceDetails,
      text: truncateForSummary(extraction.text),
      instruction:
        action.text ||
        "Summarize this PDF. Include key points, important facts, and any action items.",
      signal: session.abortSignal,
    });

    recordFinding(session, {
      id: createId("finding"),
      tabAlias: session.activeTabAlias,
      label: source.label,
      text: summary,
      createdAt: Date.now(),
    });

    return {
      ok: true,
      message: `Prepared a PDF summary (${sourceDetails}) for the final response.`,
    };
  }

  function recordFinding(session: RunningSession, finding: RunFinding): void {
    session.run.findings = [...session.run.findings, finding];
    session.run.evidence = [
      ...session.run.evidence,
      {
        id: finding.id,
        kind: "finding",
        summary: `${finding.label}: ${truncateFindingText(finding.text)}`,
        tabAlias: finding.tabAlias,
        url: finding.url,
        createdAt: finding.createdAt,
      },
    ];
    touchRun(session.run);
    queueRunReportSave(session.run);
  }

  function getPromptFindings(session: RunningSession): PromptFindingInfo[] {
    return session.run.findings
      .slice(-MAX_FINDINGS_FOR_PROMPT)
      .map((finding) => ({
        tabAlias: finding.tabAlias,
        label: finding.label,
        url: finding.url,
        text: truncateFindingText(finding.text),
      }));
  }

  function truncateFindingText(text: string): string {
    const normalized = text.replace(/\s+/g, " ").trim();
    return normalized.length <= MAX_FINDING_CHARS_FOR_PROMPT
      ? normalized
      : `${normalized.slice(0, MAX_FINDING_CHARS_FOR_PROMPT)}...`;
  }

  function initializeRequirements(
    session: RunningSession,
    task: string,
    proposals?: AgentRequirementProposal[],
  ): void {
    if (session.run.requirements.length > 0) {
      return;
    }
    session.run.requirements = buildRunRequirements(task, proposals);
    touchRun(session.run);
    queueRunReportSave(session.run);
  }

  function applyRequirementUpdates(
    session: RunningSession,
    updates?: AgentRequirementUpdate[],
  ): string[] {
    if (!updates?.length || session.run.requirements.length === 0) {
      return [];
    }
    const result = updateRunRequirements(
      session.run.requirements,
      updates,
      session.run.evidence,
    );
    session.run.requirements = result.requirements;
    if (result.changed) {
      touchRun(session.run);
      queueRunReportSave(session.run);
    }
    return result.rejected;
  }

  function getCompletionLedgerIssues(
    report: RunReport,
    outcome: AgentAction["outcome"],
  ): string[] {
    return inspectCompletionLedger(report, outcome);
  }

  async function validateCompletionWithModel(
    session: RunningSession,
    observation: PageObservation,
    proposedReport: string,
  ): Promise<{ accepted: boolean; message: string; unavailable?: boolean }> {
    const settings = session.settings;
    const messages: Array<{ role: "system" | "user"; content: string }> = [
      {
        role: "system",
        content: [
          "You validate completion of a browser task from an extension-owned evidence ledger and a fresh page observation.",
          "Return exactly one strict JSON object with no markdown or code fences, in one of these two shapes:",
          '{"mode":"browser","thought_summary":"short reason","risk_level":"low","action":{"type":"done","text":"why the evidence proves completion"}}',
          '{"mode":"browser","thought_summary":"short reason","risk_level":"low","action":{"type":"ask_user","text":"the concrete missing or contradictory work"}}',
          "Return action type done only when every requirement is supported by the supplied evidence and the fresh observation does not contradict completion.",
          "Otherwise return action type ask_user with text listing the concrete missing or contradictory work.",
          "The fresh observation covers only the current viewport region. Work outside it is proven by the evidence ledger, not by its absence from the observation.",
          "Do not infer completion from the proposed final report alone. Do not invent evidence.",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          `Task: ${session.run.task}`,
          `Proposed final report: ${proposedReport}`,
          `Requirements: ${JSON.stringify(session.run.requirements)}`,
          `Evidence: ${JSON.stringify(session.run.evidence.slice(-80))}`,
          `Fresh URL: ${observation.url}`,
          `Fresh title: ${observation.title}`,
          `Fresh text: ${observation.text.slice(0, 6_000)}`,
          `Fresh controls: ${JSON.stringify(observation.elements.slice(0, 40))}`,
        ].join("\n"),
      },
    ];

    for (let attempt = 1; ; attempt += 1) {
      try {
        const synthesisSettings = resolveRoleSettings(settings, "synthesis");
        const result = await requestModelStep(
          synthesisSettings,
          messages,
          session.abortSignal,
        );
        recordUsageEvent(result.usage, synthesisSettings);
        const action = getPlannedActions(result.response)[0];
        return action.type === "done"
          ? {
              accepted: true,
              message: action.text || result.response.thought_summary,
            }
          : {
              accepted: false,
              message:
                action.text ||
                result.response.thought_summary ||
                "The evidence did not prove completion.",
            };
      } catch (error) {
        if (
          !(error instanceof ModelClientError) ||
          error instanceof ModelRequestCancelledError ||
          !/JSON|schema/i.test(error.message)
        ) {
          throw error;
        }
        if (error.usage) recordUsageEvent(error.usage, settings);
        const retry = attempt < MAX_COMPLETION_CHECK_ATTEMPTS;
        appendLog(
          "warning",
          `The final completion check returned unusable output: ${error.message}${retry ? " Retrying the check once." : ""}`,
          formatModelErrorDetails(error),
        );
        if (!retry)
          return { accepted: false, unavailable: true, message: error.message };
      }
    }
  }

  async function summarizeTextWithModel(args: {
    settings: AgentSettings;
    title: string;
    sourceLabel: string;
    text: string;
    instruction: string;
    signal: AbortSignal;
  }): Promise<string> {
    const settings = resolveRoleSettings(args.settings, "synthesis");
    const messages: Array<{ role: "system" | "user"; content: string }> = [
      {
        role: "system",
        content: [
          "You summarize web pages and PDFs for a browser extension.",
          "Return strict JSON only.",
          'Use this schema: {"thought_summary":"summary ready","risk_level":"low","action":{"type":"done","text":"the user-facing summary"}}.',
          "Keep the summary useful, structured, and faithful to the supplied text. If the text is sparse, say what is missing.",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          `Instruction: ${args.instruction}`,
          `Title: ${args.title}`,
          `Source: ${args.sourceLabel}`,
          "",
          "Text to summarize:",
          args.text,
        ].join("\n"),
      },
    ];

    const result = await requestModelStep(settings, messages, args.signal);
    recordUsageEvent(result.usage, settings);
    const doneAction = result.response.actions?.find(
      (action) => action.type === "done",
    );
    return (
      doneAction?.text ||
      result.response.thought_summary ||
      "The model did not return a summary."
    );
  }

  function reportModelNotice(notice: ModelRequestNotice): void {
    const failed =
      notice.kind === "timeout-retry" || notice.kind === "transient-retry";
    appendLog(failed ? "warning" : "info", notice.message);
    if (failed) {
      setModelRetryStatus({
        title:
          notice.kind === "transient-retry"
            ? "Model request failed. Retrying..."
            : undefined,
        message: notice.message,
        attempt: notice.attempt,
        maxAttempts: notice.maxAttempts,
      });
    }
  }

  async function requestModelStep(
    settings: AgentSettings,
    messages: ChatMessage[],
    signal: AbortSignal,
  ): ReturnType<typeof requestAgentStep> {
    pendingModelRequestCount += 1;
    setModelRetryStatus(undefined);
    emitModelStatus();
    try {
      return await requestAgentStep(
        settings,
        messages,
        reportModelNotice,
        signal,
        requestModel,
      );
    } finally {
      pendingModelRequestCount = Math.max(0, pendingModelRequestCount - 1);
      if (pendingModelRequestCount === 0) {
        setModelRetryStatus(undefined);
      }
      emitModelStatus();
    }
  }

  function setModelRetryStatus(status: ModelRetryStatus | undefined): void {
    if (modelRetryStatus === status || (!modelRetryStatus && !status)) {
      return;
    }
    modelRetryStatus = status;
    notifySidePanel({
      type: "AGENT_MODEL_RETRY_STATUS",
      status: status || null,
    } satisfies BackgroundToSidePanelMessage);
  }

  async function resolvePdfSource(
    session: RunningSession,
    action: AgentAction,
  ): Promise<
    | { ok: true; bytes: Uint8Array; label: string }
    | { ok: false; message: string }
  > {
    if (action.fileId) {
      const stagedFiles = await loadStagedUploadFiles();
      const stagedFile = stagedFiles.find((file) => file.id === action.fileId);
      if (!stagedFile) {
        return {
          ok: false,
          message: `Staged PDF file ${action.fileId} is not available.`,
        };
      }
      return {
        ok: true,
        bytes: dataUrlToUint8Array(stagedFile.dataUrl),
        label: `${stagedFile.name} (${formatFileSize(stagedFile.size)})`,
      };
    }

    if (action.downloadId) {
      const download = await getDownloadById(action.downloadId);
      const url = download?.finalUrl || download?.url;
      if (!url) {
        return {
          ok: false,
          message: `Download ${action.downloadId} does not have a source URL that can be fetched.`,
        };
      }
      return fetchPdfBytes(url, download.filename || url);
    }

    if (action.url) {
      return fetchPdfBytes(action.url, action.url);
    }

    const activeTab = await getTabSafely(session.activeTabId);
    if (activeTab?.url && isLikelyPdfUrl(activeTab.url)) {
      return fetchPdfBytes(activeTab.url, activeTab.title || activeTab.url);
    }

    const stagedFile = await loadStagedUploadFile();
    if (stagedFile && isLikelyPdfFile(stagedFile)) {
      return {
        ok: true,
        bytes: dataUrlToUint8Array(stagedFile.dataUrl),
        label: `${stagedFile.name} (${formatFileSize(stagedFile.size)})`,
      };
    }

    const latestPdfDownload = (await getRecentDownloads(10)).find((download) =>
      isDownloadLikelyPdf(download),
    );
    const downloadUrl = latestPdfDownload?.finalUrl || latestPdfDownload?.url;
    if (downloadUrl) {
      return fetchPdfBytes(
        downloadUrl,
        latestPdfDownload.filename || downloadUrl,
      );
    }

    return {
      ok: false,
      message:
        "No PDF source was found. Provide a PDF url, downloadId, or stage a PDF file in the side panel.",
    };
  }

  async function fetchPdfBytes(
    url: string,
    label: string,
  ): Promise<
    | { ok: true; bytes: Uint8Array; label: string }
    | { ok: false; message: string }
  > {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, message: "PDF URL is invalid." };
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        message:
          "PDF summarization can fetch http(s) URLs or use a staged local PDF.",
      };
    }

    try {
      const response = await fetch(parsed.toString(), {
        credentials: "include",
      });
      if (!response.ok) {
        return {
          ok: false,
          message: `Could not fetch PDF (${response.status}) from ${parsed.toString()}.`,
        };
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { ok: true, bytes, label };
    } catch (error) {
      return {
        ok: false,
        message: `Could not fetch PDF from ${parsed.toString()}. ${getErrorMessage(error)}`,
      };
    }
  }

  async function listDownloads(
    maxItems?: number,
  ): Promise<{ ok: boolean; message: string; recoverable?: boolean }> {
    const downloads = await getRecentDownloads(
      Math.min(Math.max(Number(maxItems || 8), 1), 20),
    );
    if (downloads.length === 0) {
      return {
        ok: true,
        message: "No recent downloads were found.",
      };
    }

    return {
      ok: true,
      message: `Recent downloads:\n${downloads.map(formatDownloadForLog).join("\n")}`,
    };
  }

  async function getDownloadById(
    downloadId: number,
  ): Promise<chrome.downloads.DownloadItem | undefined> {
    const downloads = await chrome.downloads.search({ id: downloadId });
    return downloads[0];
  }

  async function getRecentDownloads(
    limit: number,
  ): Promise<chrome.downloads.DownloadItem[]> {
    if (!chrome.downloads?.search) {
      return [];
    }

    return chrome.downloads.search({
      limit,
      orderBy: ["-startTime"],
    });
  }

  async function getRecentDownloadsForPrompt(limit: number): Promise<
    Array<{
      id: number;
      filename?: string;
      url?: string;
      mime?: string;
      state?: string;
      totalBytes?: number;
      exists?: boolean;
    }>
  > {
    return (await getRecentDownloads(limit)).map((download) => ({
      id: download.id,
      filename: download.filename,
      url: download.finalUrl || download.url,
      mime: download.mime,
      state: download.state,
      totalBytes: download.totalBytes,
      exists: download.exists,
    }));
  }

  function formatDownloadForLog(
    download: chrome.downloads.DownloadItem,
  ): string {
    const filename = download.filename
      ? download.filename.split(/[\\/]/).pop() || download.filename
      : "download";
    const size =
      download.totalBytes && download.totalBytes > 0
        ? ` ${formatFileSize(download.totalBytes)}`
        : "";
    const mime = download.mime ? ` ${download.mime}` : "";
    const url = download.finalUrl || download.url || "";
    return `#${download.id} ${filename}${size}${mime}${url ? ` <${url}>` : ""}`;
  }

  function toPromptStagedFile(file: StagedUploadFile): {
    id: string;
    name: string;
    type: string;
    size: number;
  } {
    return {
      id: file.id,
      name: file.name,
      type: file.type,
      size: file.size,
    };
  }

  function isLikelyPdfFile(file: StagedUploadFile): boolean {
    return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  }

  function isDownloadLikelyPdf(
    download: chrome.downloads.DownloadItem,
  ): boolean {
    return (
      download.mime === "application/pdf" ||
      isLikelyPdfUrl(download.filename) ||
      isLikelyPdfUrl(download.finalUrl || download.url)
    );
  }

  function isLikelyPdfUrl(url?: string): boolean {
    return Boolean(
      url && (/\.pdf(?:[?#].*)?$/i.test(url) || /application\/pdf/i.test(url)),
    );
  }

  function truncateForSummary(text: string): string {
    return text.length <= MAX_SUMMARY_INPUT_CHARS
      ? text
      : `${text.slice(0, MAX_SUMMARY_INPUT_CHARS - 32)}\n[truncated for summary]`;
  }

  async function observePageSafely(
    tabId: number,
  ): Promise<PageObservation | undefined> {
    try {
      return await observePage(tabId);
    } catch (error) {
      console.warn(
        "[BYOK Agent] Could not observe page after browser navigation.",
        error,
      );
      return undefined;
    }
  }

  async function getTabSafely(
    tabId: number,
  ): Promise<chrome.tabs.Tab | undefined> {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      return undefined;
    }
  }

  async function waitForTabToSettle(
    tabId: number,
    previousUrl?: string,
  ): Promise<void> {
    const startedAt = Date.now();

    while (Date.now() - startedAt < TAB_SETTLE_TIMEOUT_MS) {
      const tab = await getTabSafely(tabId);
      if (!tab) {
        return;
      }

      const urlChanged = previousUrl && tab.url && tab.url !== previousUrl;
      if (
        tab.status === "complete" &&
        (!previousUrl || urlChanged || Date.now() - startedAt > 700)
      ) {
        await sleep(250);
        return;
      }

      await sleep(120);
    }
  }

  function shouldRecoverFromClosedMessageChannel(
    action: AgentAction,
    error: unknown,
  ): boolean {
    if (!canActionUnloadContentScript(action)) {
      return false;
    }

    const message = getErrorMessage(error);
    return /message channel closed|asynchronous response|receiving end does not exist|extension context invalidated|context invalidated/i.test(
      message,
    );
  }

  function canActionUnloadContentScript(action: AgentAction): boolean {
    return (
      action.type === "click" ||
      action.type === "multi_click" ||
      action.type === "click_at" ||
      action.type === "press_key" ||
      action.type === "navigate" ||
      action.type === "go_back"
    );
  }

  function recordObservationEvidence(
    session: RunningSession,
    observation: PageObservation,
  ): void {
    const latest = session.run.evidence[session.run.evidence.length - 1];
    const summary = `Observed ${observation.title || observation.url}`;
    if (
      latest?.kind === "observation" &&
      latest.url === observation.url &&
      latest.summary === summary
    ) {
      return;
    }

    session.run.evidence = [
      ...session.run.evidence,
      {
        id: createId("evidence"),
        kind: "observation",
        summary,
        tabAlias: session.activeTabAlias,
        url: observation.url,
        createdAt: Date.now(),
      },
    ];
    touchRun(session.run);
  }

  function recordDocumentEvidence(
    session: RunningSession,
    document: FullPageDocument,
  ): void {
    session.run.evidence = [
      ...session.run.evidence,
      {
        id: createId("evidence"),
        kind: "observation",
        summary: `Read full-page document ${document.title || document.url} (${document.sourceCharacters} characters${
          document.truncated ? ", truncated" : ""
        }).`,
        tabAlias: session.activeTabAlias,
        url: document.url,
        createdAt: Date.now(),
      },
    ];
    touchRun(session.run);
    queueRunReportSave(session.run);
  }

  function recordVisualEvidence(
    session: RunningSession,
    screenshot: PromptScreenshotInfo,
    modelSummary: string,
  ): void {
    session.run.evidence = [
      ...session.run.evidence,
      {
        id: createId("evidence"),
        kind: "observation",
        summary: `Visual inspection of ${screenshot.title || screenshot.url || screenshot.tabAlias}: ${modelSummary}`,
        tabAlias: screenshot.tabAlias,
        url: screenshot.url,
        createdAt: Date.now(),
      },
    ];
    touchRun(session.run);
    queueRunReportSave(session.run);
  }

  function recordActionEvidence(
    session: RunningSession,
    action: AgentAction,
    message: string,
    target?: DomElementInfo,
  ): void {
    const trackedTab = findTrackedTab(session);
    const detail = formatEvidenceTarget(action, target);
    session.run.evidence = [
      ...session.run.evidence,
      {
        id: createId("evidence"),
        kind: "action",
        step: describeStep(action, target),
        summary: `${formatAction(action)}${detail ? ` [${detail}]` : ""}: ${message}`,
        tabAlias: session.activeTabAlias,
        url: trackedTab?.url,
        createdAt: Date.now(),
      },
    ];
    touchRun(session.run);
  }

  // Lets the completion check verify what was entered where, without persisting sensitive values.
  function formatEvidenceTarget(
    action: AgentAction,
    target: DomElementInfo | undefined,
  ): string {
    if (!target) return "";
    const parts = [
      target.label ? `label ${JSON.stringify(target.label.slice(0, 80))}` : "",
      target.questionNumber ? `problem ${target.questionNumber}` : "",
      target.nearbyText ? `near ${JSON.stringify(target.nearbyText)}` : "",
    ];
    if (
      (action.type === "fill" ||
        action.type === "type" ||
        action.type === "select") &&
      action.text &&
      !target.isSensitive &&
      target.type !== "password"
    ) {
      parts.push(`value ${JSON.stringify(action.text.slice(0, 120))}`);
    }
    return parts.filter(Boolean).join(", ");
  }

  function finishRun(
    session: RunningSession,
    status: Exclude<RunStatus, "running">,
    failureReason?: string,
    finalReport?: string,
  ): void {
    const now = Date.now();
    session.run.status = status;
    session.run.failureReason = failureReason;
    session.run.finalReport = finalReport || session.run.finalReport;
    session.run.usage = usageSnapshot;
    session.run.updatedAt = now;
    session.run.endedAt = now;
    queueRunReportSave(session.run);
  }

  function touchRun(report: RunReport): void {
    report.updatedAt = Date.now();
  }

  function queueRunReportSave(report: RunReport): void {
    if (
      historyDisabledRunIds.has(report.id) ||
      isRunPersistencePending(report)
    ) {
      return;
    }
    void enqueueRunReportSave(report).catch((error: unknown) => {
      console.warn("Could not persist run report.", error);
    });
  }

  async function persistRunReport(report: RunReport): Promise<void> {
    if (
      historyDisabledRunIds.has(report.id) ||
      isRunPersistencePending(report)
    ) {
      return;
    }
    await enqueueRunReportSave(report);
  }

  function isRunPersistencePending(report: RunReport): boolean {
    return (
      runningSession?.run.id === report.id &&
      !runningSession.runPersistenceEnabled
    );
  }

  function enqueueRunReportSave(report: RunReport): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(report)) as RunReport;
    runReportWriteQueue = runReportWriteQueue
      .catch(() => undefined)
      .then(async () => {
        await saveRunReport(snapshot);
      });
    return runReportWriteQueue;
  }

  function stopCurrentTask(
    reason: string,
    status: Exclude<RunStatus, "running"> = "stopped",
  ): void {
    activeTaskAbortController?.abort();

    if (runningSession && !runningSession.stopped) {
      runningSession.stopped = true;
      if (runningSession.run.status === "running") {
        finishRun(runningSession, status, reason);
      }
      appendLog("warning", reason);
    }

    if (directChatTaskId) {
      directChatTaskId = undefined;
      appendLog("warning", reason);
    }

    emitStatus();
  }

  // Logs what the agent is about to do, for the step list in the chat.
  function appendStepLog(
    session: RunningSession,
    action: AgentAction,
    target: DomElementInfo | undefined,
  ): void {
    const step = describeStep(action, target);
    if (!step) return;
    const location =
      session.settings.highlightActions !== false && target?.fingerprint
        ? {
            tabId: session.activeTabId,
            elementId: target.id,
            fingerprint: target.fingerprint,
          }
        : undefined;
    appendLog("info", step, undefined, {
      runId: session.taskId,
      target: location,
    });
  }

  function appendLog(
    level: AgentLogEntry["level"],
    message: string,
    details?: string,
    step?: Pick<AgentLogEntry, "runId" | "target">,
  ): void {
    if (!step && isHiddenActionLog(message)) {
      return;
    }

    const entry: AgentLogEntry = {
      id: createId("log"),
      ...(step?.runId ? { runId: step.runId } : {}),
      ...(step?.target ? { target: step.target } : {}),
      level,
      message,
      ...(details ? { details } : {}),
      timestamp: Date.now(),
    };

    logs = [...logs, entry].slice(-MAX_LOG_ENTRIES);
    notifySidePanel({
      type: "AGENT_LOG",
      entry,
    } satisfies BackgroundToSidePanelMessage);
  }

  function selectActiveThread(threadId: string): void {
    const found = chatThreads.find((t) => t.id === threadId);
    if (!found) return;
    activeThreadId = found.id;
    pendingChatContinuation = undefined;
  }

  function setChatMessages(messages: AgentChatMessage[]): void {
    if (!chatThreads.some((thread) => thread.id === activeThreadId)) {
      addChatThread({ id: activeThreadId, messages });
      return;
    }
    chatThreads = chatThreads.map((thread) =>
      thread.id === activeThreadId
        ? {
            ...thread,
            title:
              thread.title === "New chat" || !thread.title.trim()
                ? deriveThreadTitle(messages)
                : thread.title,
            messages,
            updatedAt: Date.now(),
          }
        : thread,
    );
  }

  function persistActiveChatThreads(): Promise<void> {
    lastActiveThreadId = activeThreadId;
    const snapshotThreads = chatThreads.map((t) => ({
      ...t,
      messages: t.messages.map((m) => ({ ...m })),
    }));
    const currentId = activeThreadId;
    chatMessageWriteQueue = chatMessageWriteQueue
      .catch(() => undefined)
      .then(() => saveChatThreads(snapshotThreads, currentId));
    return chatMessageWriteQueue;
  }

  function publishThreads(): void {
    if (!activeThreadId) return;
    // Another window can delete the chat that is open here.
    if (!chatThreads.some((thread) => thread.id === activeThreadId)) {
      activeThreadId = chatThreads[0].id;
      pendingChatContinuation = undefined;
    }
    notifySidePanel({
      type: "AGENT_THREADS_UPDATED",
      threads: chatThreads,
      activeThreadId,
    } satisfies BackgroundToSidePanelMessage);
  }

  function appendChatMessage(
    role: AgentChatMessage["role"],
    content: string,
    kind: AgentChatMessage["kind"],
    runId?: string,
    extra?: {
      suggestions?: string[];
      attachments?: Array<{ id: string; name: string; type: string }>;
      referencedTabs?: Array<{ title: string; url: string }>;
      streaming?: boolean;
    },
  ): AgentChatMessage {
    const timestamp = Date.now();
    const message: AgentChatMessage = {
      id: createId("chat"),
      role,
      content,
      kind,
      timestamp,
      runId,
      responseTimeMs:
        role === "assistant" && !extra?.streaming
          ? getChatResponseTimeMs(getChatMessages(), runId, timestamp)
          : undefined,
      ...(extra?.suggestions?.length ? { suggestions: extra.suggestions } : {}),
      ...(extra?.streaming ? { streaming: true } : {}),
      ...(extra?.attachments?.length ? { attachments: extra.attachments } : {}),
      ...(extra?.referencedTabs?.length
        ? { referencedTabs: extra.referencedTabs }
        : {}),
    };

    setChatMessages([...getChatMessages(), message].slice(-MAX_CHAT_MESSAGES));
    if (!extra?.streaming) {
      void persistActiveChatThreads().catch((error: unknown) => {
        console.warn("Could not persist chat messages.", error);
      });
    }
    notifySidePanel({
      type: "AGENT_CHAT_MESSAGE",
      message,
      threadId: activeThreadId,
    } satisfies BackgroundToSidePanelMessage);
    emitThreadsUpdate();
    return message;
  }

  function enqueueChatMessagesClear(): Promise<void> {
    chatMessageWriteQueue = chatMessageWriteQueue
      .catch(() => undefined)
      .then(() => clearChatMessages());
    return chatMessageWriteQueue;
  }

  function reportTaskError(
    taskId: string,
    message: string,
    details?: string,
  ): void {
    appendLog("error", message, details);
    appendChatMessage("assistant", message, "error", taskId);
  }

  async function answerDirectChat(
    instruction: string,
    priorMessages: AgentChatMessage[],
    taskId: string,
    settings: AgentSettings,
    signal: AbortSignal,
    userImages: AgentChatAttachment[] = [],
  ): Promise<void> {
    directChatTaskId = taskId;
    const synthesisSettings = resolveRoleSettings(settings, "synthesis");
    usageSnapshot = createEmptyUsageSnapshot(synthesisSettings);
    emitUsage();
    emitStatus();
    appendLog(
      "info",
      "Streaming conversational response without browser access.",
    );

    const userContent: ChatMessage["content"] =
      userImages.length > 0
        ? [
            { type: "text", text: instruction },
            ...userImages.map((img) => ({
              type: "image_url" as const,
              image_url: { url: img.dataUrl, detail: "auto" as const },
            })),
          ]
        : instruction;

    const messages: ChatMessage[] = [
      {
        role: "system",
        content:
          "You are a helpful AI assistant inside a Chrome/Edge browser extension. Answer the user clearly and concisely in Markdown without claiming to inspect or control a webpage unless they pasted or selected text/images.",
      },
      ...priorMessages.map(
        (message): ChatMessage => ({
          role: message.role,
          content: message.content,
        }),
      ),
      { role: "user", content: userContent },
    ];

    const placeholder = appendChatMessage("assistant", "", "answer", taskId, {
      streaming: true,
    });

    pendingModelRequestCount += 1;
    emitModelStatus();
    try {
      const result = await requestStreamingText(
        synthesisSettings,
        messages,
        (delta) => {
          if (directChatTaskId !== taskId) return;
          setChatMessages(
            getChatMessages().map((m) =>
              m.id === placeholder.id
                ? { ...m, content: `${m.content}${delta}` }
                : m,
            ),
          );
          notifySidePanel({
            type: "AGENT_CHAT_STREAM_DELTA",
            messageId: placeholder.id,
            delta,
            threadId: activeThreadId,
          } satisfies BackgroundToSidePanelMessage);
        },
        signal,
        reportModelNotice,
        requestModel,
      );
      recordUsageEvent(result.usage, synthesisSettings);
      if (directChatTaskId !== taskId) {
        return;
      }
      const finalText = result.text || "I could not produce an answer.";
      const finishedAt = Date.now();
      const responseTimeMs = getChatResponseTimeMs(
        getChatMessages(),
        taskId,
        finishedAt,
      );
      setChatMessages(
        getChatMessages().map((m) =>
          m.id === placeholder.id
            ? { ...m, content: finalText, streaming: false, responseTimeMs }
            : m,
        ),
      );
      notifySidePanel({
        type: "AGENT_CHAT_STREAM_DELTA",
        messageId: placeholder.id,
        delta: "",
        done: true,
        threadId: activeThreadId,
      } satisfies BackgroundToSidePanelMessage);
      await persistActiveChatThreads();
      emitThreadsUpdate();
      appendLog("success", "Conversational response streamed to Chat.");
    } catch (error) {
      if (error instanceof ModelClientError && error.usage) {
        recordUsageEvent(error.usage, synthesisSettings);
      }
      // Remove empty streaming placeholder if it errored before tokens arrived
      setChatMessages(
        getChatMessages().filter(
          (m) => !(m.id === placeholder.id && !m.content.trim()),
        ),
      );
      if (directChatTaskId === taskId) {
        if (error instanceof ModelRequestCancelledError) {
          await persistActiveChatThreads();
          emitThreadsUpdate();
        } else {
          reportTaskError(
            taskId,
            getErrorMessage(error),
            formatModelErrorDetails(error),
          );
        }
      }
    } finally {
      pendingModelRequestCount = Math.max(0, pendingModelRequestCount - 1);
      setModelRetryStatus(undefined);
      emitModelStatus();
      if (directChatTaskId === taskId) {
        directChatTaskId = undefined;
        emitStatus();
      }
    }
  }

  function logPromptBeforeModelCall(
    step: number,
    messages: ReturnType<typeof buildAgentMessages>,
  ): void {
    const safeMessages = sanitizeMessagesForLogging(messages);
    console.groupCollapsed(`[BYOK Agent] Prompt messages for step ${step}`);
    console.info({ messages: safeMessages });
    console.info("Messages JSON:", JSON.stringify(safeMessages, null, 2));
    console.groupEnd();
  }

  function isVisionUnsupportedError(error: unknown): boolean {
    return (
      error instanceof ModelClientError &&
      /image|vision|multimodal|image_url|content.*array|unsupported.*content/i.test(
        error.message,
      )
    );
  }

  function isHiddenActionLog(message: string): boolean {
    return (
      message.startsWith("Prompt sent to AI") ||
      /This page appears to be an assessment|Waiting for|model marked this action as high risk|This looks like a quiz|This looks like a payment/i.test(
        message,
      )
    );
  }

  function emitStatus(): void {
    notifySidePanel({
      type: "AGENT_STATUS",
      running: Boolean(
        (runningSession && !runningSession.stopped) || directChatTaskId,
      ),
      taskId: runningSession?.taskId || directChatTaskId,
    } satisfies BackgroundToSidePanelMessage);
  }

  function emitModelStatus(): void {
    notifySidePanel({
      type: "AGENT_MODEL_STATUS",
      waiting: pendingModelRequestCount > 0,
    } satisfies BackgroundToSidePanelMessage);
  }

  function emitUsage(): void {
    notifySidePanel({
      type: "USAGE_UPDATE",
      usage: usageSnapshot,
    } satisfies BackgroundToSidePanelMessage);
  }

  function emitWorkers(workers: ParallelWorkerStatus[]): void {
    notifySidePanel({
      type: "AGENT_WORKERS_UPDATE",
      workers,
    } satisfies BackgroundToSidePanelMessage);
  }

  async function executeRunParallel(
    session: RunningSession,
    action: AgentAction,
    taskId: string,
  ): Promise<{ ok: boolean; message: string; recoverable?: boolean }> {
    const specs = action.parallelTasks || [];
    if (specs.length === 0) {
      return {
        ok: false,
        recoverable: true,
        message: "run_parallel requires at least one parallel task.",
      };
    }

    const batch = startParallelWorkerBatch(specs, {
      parentTask: session.instruction,
      settings: session.settings,
      parentSignal: session.abortSignal,
      openWorkerTab: (url) => openBackgroundWorkerTab(session, url),
      closeWorkerTab: (tabId) => closeBackgroundWorkerTab(session, tabId),
      isWorkerTabOwned: (tabId) => isWorkerTabStillOwned(session, tabId),
      observeTab: (tabId) => observePage(tabId),
      readTabDocument: (tabId) => readPageDocument(tabId),
      executeTabAction: (tabId, tabAlias, workerAction, workerSignal) =>
        executeWorkerTabAction(
          session,
          tabId,
          tabAlias,
          workerAction,
          workerSignal,
        ),
      requestModel: async (messages, workerSignal) => {
        const result = await requestModelStep(
          session.settings,
          messages,
          workerSignal,
        );
        recordUsageEvent(result.usage, session.settings);
        return result.response;
      },
      recordFinding: ({ tabAlias, label, url, text }) => {
        recordFinding(session, {
          id: createId("finding"),
          tabAlias,
          label,
          url,
          text,
          createdAt: Date.now(),
        });
      },
      recordActionEvidence: ({
        tabAlias,
        url,
        action: workerAction,
        message,
        target,
      }) => {
        const detail = formatEvidenceTarget(workerAction, target);
        session.run.evidence = [
          ...session.run.evidence,
          {
            id: createId("evidence"),
            kind: "action",
            step: describeStep(workerAction, target),
            summary: `${formatAction(workerAction)}${detail ? ` [${detail}]` : ""}: ${message}`,
            tabAlias,
            url,
            createdAt: Date.now(),
          },
        ];
        touchRun(session.run);
        queueRunReportSave(session.run);
      },
      recordObservationEvidence: ({ tabAlias, observation }) => {
        session.run.evidence = [
          ...session.run.evidence,
          {
            id: createId("evidence"),
            kind: "observation",
            summary: `Observed ${observation.title || observation.url}`,
            tabAlias,
            url: observation.url,
            createdAt: Date.now(),
          },
        ];
        touchRun(session.run);
      },
      onLog: (level, message) => appendLog(level, message),
      onWorkersChange: (workers) => {
        if (runningSession?.taskId === taskId) {
          session.parallelWorkers = workers;
          emitWorkers(workers);
        }
      },
      sleep,
    });

    session.activeParallelBatch = batch;
    try {
      const outcomes = await batch.promise;
      return formatParallelBatchOutcome(outcomes);
    } finally {
      if (session.activeParallelBatch === batch) {
        session.activeParallelBatch = undefined;
      }
      if (runningSession?.taskId === taskId) {
        session.parallelWorkers = [];
        emitWorkers([]);
      }
    }
  }

  async function openTrackedTabsInParallel(
    session: RunningSession,
    actions: AgentAction[],
  ): Promise<{
    ok: boolean;
    recoverable?: boolean;
    message: string;
    results: ContentActionResult[];
    lastObservation?: PageObservation;
  }> {
    const results = await Promise.all(
      actions.map(async (action, index): Promise<ContentActionResult> => {
        const isLast = index === actions.length - 1;
        const opened = await openBackgroundWorkerTab(
          session,
          action.url || "",
          {
            activate: isLast,
          },
        );
        if (!opened.ok) {
          return {
            ok: false,
            recoverable: true,
            message: opened.message,
          };
        }
        if (isLast) {
          const tracked = session.tabs.find(
            (tab) => tab.tabId === opened.tab.tabId,
          );
          if (tracked) {
            setActiveTrackedTab(session, tracked);
          }
        }
        return {
          ok: true,
          message: `Opened ${opened.tab.tabAlias} in the agent tab group: ${action.url}.`,
        };
      }),
    );

    const succeeded = results.filter((entry) => entry.ok).length;
    const lastObservation = await observePageSafely(session.activeTabId);
    return {
      ok: succeeded > 0,
      recoverable: succeeded === 0,
      message: results
        .map((entry, index) =>
          formatActionResult(index, results.length, entry.message),
        )
        .join(" "),
      results,
      lastObservation,
    };
  }

  async function openBackgroundWorkerTab(
    session: RunningSession,
    url: string,
    options?: { activate?: boolean },
  ): Promise<
    | { ok: true; tab: { tabId: number; tabAlias: string } }
    | { ok: false; message: string }
  > {
    let parsed: URL;
    try {
      parsed = new URL(url, findTrackedTab(session)?.url);
    } catch {
      return { ok: false, message: `Invalid parallel worker URL: ${url}` };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        message: "Parallel workers only support http(s) URLs.",
      };
    }
    if (session.tabs.length >= MAX_TRACKED_TABS) {
      return {
        ok: false,
        message: `Tab limit (${MAX_TRACKED_TABS}) reached; could not open ${parsed.toString()}.`,
      };
    }

    const activeTab = findTrackedTab(session);
    const created = await chrome.tabs.create({
      url: parsed.toString(),
      active: options?.activate === true,
      windowId: session.windowId ?? activeTab?.windowId,
    });
    if (typeof created.id !== "number") {
      return {
        ok: false,
        message: "Chrome did not return a tab id for the worker tab.",
      };
    }

    if (session.tabs.length >= MAX_TRACKED_TABS) {
      try {
        await chrome.tabs.remove(created.id);
      } catch {
        // Tab may already be closed.
      }
      return {
        ok: false,
        message: `Tab limit (${MAX_TRACKED_TABS}) reached; could not open ${parsed.toString()}.`,
      };
    }

    const trackedTab = addTrackedTab(
      session,
      { ...created, url: created.url || parsed.toString() },
      "agent",
    );
    if (options?.activate) {
      setActiveTrackedTab(session, trackedTab);
    }
    if (!(await ensureSessionTabGroup(session, [trackedTab.tabId]))) {
      session.tabs = session.tabs.filter(
        (tab) => tab.tabId !== trackedTab.tabId,
      );
      try {
        await chrome.tabs.remove(trackedTab.tabId);
      } catch {
        // Tab may already be closed.
      }
      return {
        ok: false,
        message:
          "Could not add worker tab to the AI Agent tab group, so the tab was closed.",
      };
    }

    await waitForTabToSettle(trackedTab.tabId);
    return {
      ok: true,
      tab: { tabId: trackedTab.tabId, tabAlias: trackedTab.alias },
    };
  }

  async function closeBackgroundWorkerTab(
    session: RunningSession,
    tabId: number,
  ): Promise<void> {
    if (!session.tabs.some((tab) => tab.tabId === tabId)) {
      return;
    }
    if (session.tabs.length <= 1 || session.activeTabId === tabId) {
      return;
    }
    session.tabs = session.tabs.filter((tab) => tab.tabId !== tabId);
    try {
      await chrome.tabs.remove(tabId);
    } catch {
      // Tab may already be closed.
    }
  }

  async function isWorkerTabStillOwned(
    session: RunningSession,
    tabId: number,
  ): Promise<boolean> {
    if (!session.tabs.some((tab) => tab.tabId === tabId)) {
      return false;
    }
    const tab = await getTabSafely(tabId);
    if (!tab?.id || hasLeftSession(session, tab)) {
      session.tabs = session.tabs.filter((entry) => entry.tabId !== tabId);
      return false;
    }
    return true;
  }

  async function executeWorkerTabAction(
    session: RunningSession,
    tabId: number,
    tabAlias: string,
    action: AgentAction,
    signal: AbortSignal,
  ): Promise<{
    ok: boolean;
    message: string;
    recoverable?: boolean;
    observation?: PageObservation;
  }> {
    assertOwnedTabId(session, tabId);

    if (action.type === "go_back") {
      return goBackInTab(tabId);
    }
    if (action.type === "go_forward") {
      const before = await getTabSafely(tabId);
      try {
        await chrome.tabs.goForward(tabId);
      } catch (error) {
        return {
          ok: false,
          recoverable: true,
          message: `Could not go forward: ${getErrorMessage(error)}`,
        };
      }
      await waitForTabToSettle(tabId, before?.url);
      return {
        ok: true,
        message: `Went forward in ${tabAlias}.`,
        observation: await observePageSafely(tabId),
      };
    }
    if (action.type === "reload") {
      await chrome.tabs.reload(tabId);
      await waitForTabToSettle(tabId);
      return {
        ok: true,
        message: `Reloaded ${tabAlias}.`,
        observation: await observePageSafely(tabId),
      };
    }
    if (action.type === "summarize_page") {
      const observation = await observePage(tabId);
      const document = await readPageDocument(tabId);
      const pageText = truncateForSummary(
        document.markdown || observation.text,
      );
      if (!pageText.trim()) {
        return {
          ok: false,
          recoverable: true,
          observation,
          message: "No readable page text was available to summarize.",
        };
      }
      const summary = await summarizeTextWithModel({
        settings: session.settings,
        title: document.title || observation.title || observation.url,
        sourceLabel: document.url,
        text: pageText,
        instruction:
          action.text || "Summarize this web page clearly and concisely.",
        signal,
      });
      recordFinding(session, {
        id: createId("finding"),
        tabAlias,
        label: observation.title || observation.url,
        url: observation.url,
        text: summary,
        createdAt: Date.now(),
      });
      return {
        ok: true,
        observation,
        message: `Summarized ${document.title || observation.title || observation.url}.`,
      };
    }
    if (action.type === "wait_for") {
      const condition = action.waitCondition;
      if (!condition) {
        return {
          ok: false,
          recoverable: true,
          message: "wait_for requires waitCondition.",
        };
      }
      const timeoutMs = Math.min(
        Math.max(action.timeoutMs || DEFAULT_WAIT_TIMEOUT_MS, 250),
        MAX_WAIT_TIMEOUT_MS,
      );
      const tabBefore = await getTabSafely(tabId);
      const baselineUrl = action.url || tabBefore?.url;
      const startedAt = Date.now();
      let previousSignature: string | undefined;
      let stableSamples = 0;
      while (Date.now() - startedAt < timeoutMs) {
        if (signal.aborted) {
          return { ok: true, message: "Wait stopped by user." };
        }
        const check = await checkWaitConditionSafely(tabId, {
          condition,
          text: action.text,
          elementId: action.elementId,
          baselineUrl,
        });
        if (check) {
          let matched = check.matched;
          if (condition === "dom_stable") {
            const progress = advanceDomStability(
              previousSignature,
              stableSamples,
              check.signature,
              check.readyState,
              DOM_STABLE_SAMPLE_COUNT,
            );
            stableSamples = progress.stableSamples;
            previousSignature = progress.signature;
            matched = progress.matched;
          }
          if (matched) {
            return {
              ok: true,
              message: `Wait condition ${condition} met after ${Date.now() - startedAt}ms.`,
              observation: await observePageSafely(tabId),
            };
          }
        }
        await sleep(WAIT_POLL_INTERVAL_MS);
      }
      return {
        ok: false,
        recoverable: true,
        message: `Timed out after ${timeoutMs}ms waiting for ${condition}.`,
        observation: await observePageSafely(tabId),
      };
    }

    return executeAction(tabId, action);
  }

  function formatParallelBatchOutcome(outcomes: ParallelWorkerOutcome[]): {
    ok: boolean;
    message: string;
    recoverable?: boolean;
  } {
    const completed = outcomes.filter(
      (item) => item.status === "completed",
    ).length;
    const lines = outcomes.map(
      (item, index) =>
        `${index + 1}. [${item.tabAlias || "no-tab"}] ${item.label} (${item.status}): ${item.summary.slice(0, 320)}`,
    );
    return {
      ok: completed > 0,
      recoverable: completed === 0,
      message: `Parallel batch finished (${completed}/${outcomes.length} completed):\n${lines.join("\n")}`,
    };
  }

  function createEmptyUsageSnapshot(settings?: {
    provider: AgentUsageSnapshot["provider"];
    model: string;
  }): AgentUsageSnapshot {
    return {
      requestCount: 0,
      successfulRequestCount: 0,
      cacheHitRequestCount: 0,
      promptTokens: 0,
      cachedPromptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      totalLatencyMs: 0,
      costConfigured: false,
      provider: settings?.provider,
      model: settings?.model,
    };
  }

  function recordUsageEvent(
    event: ModelUsageEvent,
    settings: {
      inputTokenCostPerMillion?: number;
      cachedInputTokenCostPerMillion?: number;
      outputTokenCostPerMillion?: number;
    },
  ): void {
    const promptTokens = event.promptTokens || 0;
    const cachedPromptTokens = event.cachedPromptTokens || 0;
    const completionTokens = event.completionTokens || 0;
    const totalTokens = event.totalTokens || promptTokens + completionTokens;
    const requestCount = usageSnapshot.requestCount + 1;
    const totalLatencyMs = usageSnapshot.totalLatencyMs + event.elapsedMs;
    const estimatedEventCost = estimateUsageCost(event, settings);
    const costConfigured =
      usageSnapshot.costConfigured || typeof estimatedEventCost === "number";

    usageSnapshot = {
      jev: usageSnapshot.jev,
      requestCount,
      successfulRequestCount:
        usageSnapshot.successfulRequestCount + (event.ok ? 1 : 0),
      cacheHitRequestCount:
        usageSnapshot.cacheHitRequestCount + (cachedPromptTokens > 0 ? 1 : 0),
      promptTokens: usageSnapshot.promptTokens + promptTokens,
      cachedPromptTokens: usageSnapshot.cachedPromptTokens + cachedPromptTokens,
      completionTokens: usageSnapshot.completionTokens + completionTokens,
      totalTokens: usageSnapshot.totalTokens + totalTokens,
      totalLatencyMs,
      averageLatencyMs: Math.round(totalLatencyMs / requestCount),
      lastLatencyMs: event.elapsedMs,
      lastStatus: event.status,
      estimatedCostUsd:
        typeof estimatedEventCost === "number"
          ? (usageSnapshot.estimatedCostUsd || 0) + estimatedEventCost
          : usageSnapshot.estimatedCostUsd,
      costConfigured,
      provider: event.provider,
      model: event.model,
      updatedAt: event.timestamp,
    };

    console.info("[BYOK Agent] Usage dashboard update:", usageSnapshot);
    if (runningSession) {
      runningSession.run.usage = usageSnapshot;
      touchRun(runningSession.run);
      queueRunReportSave(runningSession.run);
    }
    emitUsage();
  }

  function estimateUsageCost(
    event: ModelUsageEvent,
    settings: {
      inputTokenCostPerMillion?: number;
      cachedInputTokenCostPerMillion?: number;
      outputTokenCostPerMillion?: number;
    },
  ): number | undefined {
    const hasInputRate = typeof settings.inputTokenCostPerMillion === "number";
    const hasCachedRate =
      typeof settings.cachedInputTokenCostPerMillion === "number";
    const hasOutputRate =
      typeof settings.outputTokenCostPerMillion === "number";
    if (!hasInputRate && !hasCachedRate && !hasOutputRate) {
      return undefined;
    }

    const promptTokens = event.promptTokens || 0;
    const cachedPromptTokens = Math.min(
      event.cachedPromptTokens || 0,
      promptTokens,
    );
    const uncachedPromptTokens = Math.max(0, promptTokens - cachedPromptTokens);
    const inputRate = settings.inputTokenCostPerMillion || 0;
    const cachedInputRate = hasCachedRate
      ? settings.cachedInputTokenCostPerMillion || 0
      : inputRate;
    const outputRate = settings.outputTokenCostPerMillion || 0;

    return (
      (uncachedPromptTokens * inputRate +
        cachedPromptTokens * cachedInputRate +
        (event.completionTokens || 0) * outputRate) /
      1_000_000
    );
  }

  function isStopped(taskId: string): boolean {
    return (
      !runningSession ||
      runningSession.taskId !== taskId ||
      runningSession.stopped
    );
  }
}

function isSupportedTabUrl(url?: string): url is string {
  if (!url) {
    return false;
  }

  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function getPlannedActions(
  modelResponse: AgentModelResponse,
  maxActionsPerResponse?: number,
): AgentAction[] {
  const fallbackAction: AgentAction = {
    type: "done",
    text: "No action returned by the model.",
  };
  const actions = modelResponse.actions?.length
    ? modelResponse.actions
    : modelResponse.action
      ? [modelResponse.action]
      : [fallbackAction];

  return actions.slice(
    0,
    normalizePositiveInteger(
      maxActionsPerResponse,
      DEFAULT_SETTINGS.maxActionsPerResponse!,
    ),
  );
}

function formatActions(actions: AgentAction[]): string {
  if (actions.length === 1) {
    return formatAction(actions[0]);
  }

  const visibleActions = actions
    .slice(0, MAX_ACTION_LOG_PREVIEW)
    .map(formatAction)
    .join(" -> ");
  const suffix =
    actions.length > MAX_ACTION_LOG_PREVIEW
      ? ` -> ... (${actions.length - MAX_ACTION_LOG_PREVIEW} more)`
      : "";
  return `${actions.length} actions: ${visibleActions}${suffix}`;
}

function formatAction(action: AgentAction): string {
  if (action.type === "multi_click") {
    return `select ${action.elementIds?.length || 0} options`;
  }
  if (action.type === "multi_drag") {
    return `drag ${action.dragPairs?.length || 0} pairs`;
  }
  if (action.type === "upload_file") {
    return `upload file to ${action.elementId || "file input"}`;
  }
  if (action.type === "summarize_page") {
    return "summarize page";
  }
  if (action.type === "read_page") {
    return "read full page";
  }
  if (action.type === "inspect_screenshot") {
    return "inspect screenshot";
  }
  if (action.type === "summarize_pdf") {
    return action.downloadId
      ? `summarize PDF download #${action.downloadId}`
      : `summarize PDF ${action.url || action.fileId || ""}`.trim();
  }
  if (action.type === "list_downloads") {
    return "list downloads";
  }
  if (action.type === "drag") {
    return `drag ${action.elementId || "source"} to ${action.targetElementId || "target"}`;
  }
  if (action.type === "fill") {
    return `fill ${action.elementId || "element"}`;
  }
  if (action.type === "type") {
    return `type into ${action.elementId || "element"}`;
  }
  if (action.type === "select") {
    return `select on ${action.elementId || "element"}`;
  }
  if (action.type === "hover") {
    return `point at ${action.elementId || "element"}`;
  }
  if (action.type === "click_at") {
    return `click at position ${action.x}, ${action.y}`;
  }
  if (action.type === "press_key") {
    return `press ${action.key || action.text || "key"}`;
  }
  if (action.type === "click") {
    return `click ${action.elementId || "element"}`;
  }
  if (action.type === "navigate") {
    return `navigate to ${action.url || "URL"}`;
  }
  if (action.type === "go_back") {
    return "go back";
  }
  if (action.type === "go_forward") {
    return "go forward";
  }
  if (action.type === "reload") {
    return `reload ${action.tabAlias || "active tab"}`;
  }
  if (action.type === "open_tab") {
    return `open tab ${action.url || "URL"}`;
  }
  if (action.type === "switch_tab") {
    return `switch to ${action.tabAlias || "tab"}`;
  }
  if (action.type === "close_tab") {
    return `close ${action.tabAlias || "active tab"}`;
  }
  if (action.type === "run_parallel") {
    return `run ${action.parallelTasks?.length || 0} parallel tab workers`;
  }
  if (action.type === "wait_for") {
    return `wait for ${action.waitCondition || "condition"}`;
  }
  if (action.type === "scroll") {
    return `scroll ${action.direction || "down"}`;
  }
  if (action.type === "find_in_page") {
    return `find "${action.text || ""}" in page`;
  }
  return action.type;
}

function formatActionResult(
  index: number,
  total: number,
  message: string,
): string {
  return total > 1 ? `[${index + 1}/${total}] ${message}` : message;
}

function formatCompletedAction(
  index: number,
  action: AgentAction,
  message: string,
  status: "done" | "skipped",
): string {
  return `${index + 1}. ${status}: ${formatAction(action)} -> ${message}`;
}

function formatActionFailure(
  index: number,
  action: AgentAction,
  message: string,
): string {
  return `${index + 1}. failed: ${formatAction(action)} -> ${message}`;
}

function buildPreviousResultForModel(result: ActionLoopResult): string {
  const parts = [
    `Last browser execution result: ${result.message}`,
    formatCompletedActionsForModel(result.completedActions),
    result.failedAction
      ? `Action needing correction: ${result.failedAction}`
      : "",
    result.recoverable
      ? "Recovery note: the page was re-observed after the issue. Continue from the current observation, do not retry stale or non-editable element IDs, use the focused or empty fillable control when available, and do not repeat completed actions."
      : "",
    result.lastObservation
      ? formatObservationProgress(result.lastObservation)
      : "",
  ].filter(Boolean);

  return parts.join("\n");
}

function buildModelErrorProgress(
  previousResult: string | undefined,
  errorMessage: string,
): string {
  return [
    previousResult
      ? `Progress before invalid model JSON:\n${previousResult}`
      : "",
    `The last AI response could not be used: ${errorMessage}`,
    "Return valid strict JSON using action or actions, and continue from the current page observation without repeating completed actions.",
  ]
    .filter(Boolean)
    .join("\n");
}

function formatCompletedActionsForModel(completedActions: string[]): string {
  if (completedActions.length === 0) {
    return "";
  }

  const hiddenCount = Math.max(
    0,
    completedActions.length - MAX_PROGRESS_LINES_FOR_PROMPT,
  );
  const visibleActions = completedActions.slice(-MAX_PROGRESS_LINES_FOR_PROMPT);
  const prefix = hiddenCount
    ? `Completed actions before this AI call (${hiddenCount} earlier omitted, latest shown):`
    : "Completed actions before this AI call:";
  return [prefix, ...visibleActions.map((action) => `- ${action}`)].join("\n");
}

function formatObservationProgress(observation: PageObservation): string {
  const focusedElement = observation.elements.find(
    (element) => element.isFocused,
  );
  const filledElements = observation.elements
    .filter(hasCompletedControlValue)
    .slice(0, 8)
    .map(
      (element) =>
        `${element.id}${element.questionNumber ? ` problem=${element.questionNumber}` : ""} ${
          element.value
            ? `value=${element.value}`
            : `checkedState=${element.checkedState}`
        }`,
    );

  return [
    `Latest page after browser execution: ${observation.title || observation.url}`,
    observation.viewport
      ? `Viewport after execution: scrollY=${observation.viewport.scrollY}, pageProgress=${observation.viewport.progressPercent}%`
      : "",
    focusedElement
      ? `Focused element after execution: ${focusedElement.id} ${focusedElement.label || focusedElement.text || focusedElement.tag}`
      : "",
    filledElements.length
      ? `Visible filled fields after execution: ${filledElements.join(" | ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function hasCompletedControlValue(
  element: PageObservation["elements"][number],
): boolean {
  if (element.checkedState) {
    return (
      element.checkedState === "checked" || element.checkedState === "mixed"
    );
  }

  return Boolean(
    element.value && !/\bunchecked\)?$/i.test(element.value.trim()),
  );
}

function getInterActionDelay(action: AgentAction): number {
  if (isNavigationLikeAction(action)) {
    return 1200;
  }
  if (action.type === "drag" || action.type === "multi_drag") {
    return 300;
  }
  return 180;
}

function countFinishedEntries(run: RunReport): number {
  return run.requirements
    .flatMap((requirement) => [requirement, ...(requirement.items || [])])
    .filter((entry) => entry.status !== "pending").length;
}

function shouldHaltBatchAfterAction(action: AgentAction): boolean {
  return (
    isNavigationLikeAction(action) ||
    action.type === "run_parallel" ||
    action.type === "hover" ||
    action.type === "click_at" ||
    (action.type === "press_key" && action.key === "Enter") ||
    action.type === "wait_for" ||
    action.type === "read_page" ||
    action.type === "find_in_page" ||
    action.type === "inspect_screenshot"
  );
}

function isNavigationLikeAction(action: AgentAction): boolean {
  return (
    action.type === "navigate" ||
    action.type === "go_back" ||
    action.type === "go_forward" ||
    action.type === "reload" ||
    action.type === "open_tab" ||
    action.type === "switch_tab" ||
    action.type === "close_tab"
  );
}

interface DuplicateInputAction {
  message: string;
}

function getDuplicateInputAction(
  action: AgentAction,
  completedInputActions: Set<string>,
  tabAlias: string,
): DuplicateInputAction | undefined {
  const key = getInputActionKey(action, tabAlias);
  if (!key || !completedInputActions.has(key)) {
    return undefined;
  }

  if (action.type === "multi_click") {
    return {
      message: `Skipped repeated multi_click for ${action.elementIds?.length || 0} options; that option set was already handled.`,
    };
  }

  if (action.type === "multi_drag") {
    return {
      message: `Skipped repeated multi_drag for ${action.dragPairs?.length || 0} pairs; that drag/drop set was already handled.`,
    };
  }

  if (action.type === "upload_file") {
    return {
      message: `Skipped repeated upload_file on ${action.elementId}; that file input was already handled.`,
    };
  }

  if (action.type === "drag") {
    return {
      message: `Skipped repeated drag from ${action.elementId} to ${action.targetElementId}; that drag/drop action was already handled.`,
    };
  }

  return {
    message: `Skipped repeated ${action.type} on ${action.elementId}; that field was already handled. Focus was not advanced.`,
  };
}

function rememberCompletedInputAction(
  action: AgentAction,
  completedInputActions: Set<string>,
  tabAlias: string,
): void {
  const key = getInputActionKey(action, tabAlias);
  if (key) {
    completedInputActions.add(key);
  }
}

function getInputActionKey(
  action: AgentAction,
  tabAlias: string,
): string | undefined {
  // These say what the result must be, so repeating them later can be right.
  if (action.replace || action.checked !== undefined) {
    return undefined;
  }

  const prefix = `${tabAlias}:${action.guard?.documentId || "unguarded"}:`;
  if (action.type === "multi_click") {
    return action.elementIds?.length
      ? `${prefix}multi_click:${[...action.elementIds].sort().join(",")}`
      : undefined;
  }

  if (action.type === "multi_drag") {
    return action.dragPairs?.length
      ? `${prefix}multi_drag:${action.dragPairs.map((pair) => `${pair.elementId}->${pair.targetElementId}`).join("|")}`
      : undefined;
  }

  if (action.type === "drag") {
    return action.elementId && action.targetElementId
      ? `${prefix}drag:${action.elementId}->${action.targetElementId}`
      : undefined;
  }

  if (action.type === "upload_file") {
    return action.elementId
      ? `${prefix}upload_file:${action.elementId}:${action.fileId || "staged"}`
      : undefined;
  }

  if (
    (action.type !== "fill" &&
      action.type !== "type" &&
      action.type !== "select") ||
    !action.elementId
  ) {
    return undefined;
  }

  if (action.type === "fill" || action.type === "type") {
    return `${prefix}fill:${action.elementId}`;
  }

  if (typeof action.text !== "string") {
    return undefined;
  }

  return `${prefix}select:${action.elementId}:${normalizeActionText(action.text)}`;
}

function normalizeActionText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function getErrorMessage(error: unknown): string {
  if (error instanceof ModelClientError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
