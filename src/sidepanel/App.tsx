import { useEffect, useMemo, useState } from "react";
import {
  MessageCircle,
  History as HistoryIcon,
  MoreVertical,
  Moon,
  SlidersHorizontal,
  SquareTerminal,
  Sun
} from "lucide-react";
import { DEFAULT_SETTINGS, hasRequiredCredentials } from "../shared/defaults";
import { createId } from "../shared/ids";
import {
  RUN_REPORTS_KEY,
  clearRunReports,
  deleteRunReport,
  loadRunReports,
  loadSettings,
  saveSettings,
} from "../shared/storage";
import type {
  AgentChatMessage,
  AgentLogEntry,
  AgentSettings,
  AgentUsageSnapshot,
  BackgroundToSidePanelMessage,
  ChatSendOptions,
  ChatThread,
  ModelRetryStatus,
  OpenTabInfo,
  PageSelectionInfo,
  ParallelWorkerStatus,
  RunReport,
  SidePanelToBackgroundMessage
} from "../shared/types";
import { ActionLog } from "./components/ActionLog";
import { ChatPanel } from "./components/ChatPanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { UsageDashboard } from "./components/UsageDashboard";
import { RunHistory } from "./components/RunHistory";
import { connectModelTransport } from "./modelTransport";

type View = "chat" | "history" | "console" | "settings";
const AGENT_STATE_RECONCILE_INTERVAL_MS = 10_000;

export function App() {
  const [view, setView] = useState<View>("chat");
  const [settings, setSettings] = useState<AgentSettings>(DEFAULT_SETTINGS);
  const [logs, setLogs] = useState<AgentLogEntry[]>([]);
  const [chatMessages, setChatMessages] = useState<AgentChatMessage[]>([]);
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>("thread-default");
  const [incomingSelection, setIncomingSelection] = useState<PageSelectionInfo | undefined>();
  const [incomingPrompt, setIncomingPrompt] = useState<
    { id: string; prompt: string; selection?: PageSelectionInfo; autoSend?: boolean } | undefined
  >();
  const [usage, setUsage] = useState<AgentUsageSnapshot>(createEmptyUsageSnapshot());
  const [reports, setReports] = useState<RunReport[]>([]);
  const [running, setRunning] = useState(false);
  const [waitingForModel, setWaitingForModel] = useState(false);
  const [modelRetryStatus, setModelRetryStatus] = useState<ModelRetryStatus>();
  const [workers, setWorkers] = useState<ParallelWorkerStatus[]>([]);
  const [notice, setNotice] = useState<string | undefined>();

  useEffect(() => connectModelTransport(), []);

  useEffect(() => {
    void loadSettings().then(setSettings);
    void loadRunReports().then(setReports);
    void sendBackgroundMessage({ type: "SIDEPANEL_GET_STATE" }).then((state) => {
      if (isAgentState(state)) {
        setRunning(state.running);
        setWaitingForModel(state.waitingForModel || false);
        setModelRetryStatus(state.modelRetryStatus);
        setLogs(filterHiddenActionLogs(state.logs));
        setChatMessages(state.chatMessages || []);
        if (state.threads) setThreads(state.threads);
        if (state.activeThreadId) setActiveThreadId(state.activeThreadId);
        setUsage(state.usage || createEmptyUsageSnapshot());
        setWorkers(state.workers || []);
      }
    });
    void sendBackgroundMessage({ type: "SIDEPANEL_CONSUME_CONTEXT_PROMPT" })
      .then((res) => {
        if (
          res &&
          typeof res === "object" &&
          "contextPrompt" in res &&
          res.contextPrompt &&
          typeof res.contextPrompt === "object"
        ) {
          const cp = res.contextPrompt as {
            prompt: string;
            selection?: PageSelectionInfo;
            autoSend?: boolean;
          };
          setView("chat");
          setIncomingPrompt({ id: createId("ctx"), ...cp });
          if (cp.selection) setIncomingSelection(cp.selection);
        }
      })
      .catch(() => undefined);

    const listener = (message: BackgroundToSidePanelMessage) => {
      if (message.type === "AGENT_LOG") {
        if (!isHiddenActionLog(message.entry.message)) {
          setLogs((current) => [...current, message.entry].slice(-80));
        }
      }
      if (message.type === "AGENT_CHAT_MESSAGE") {
        setChatMessages((current) => {
          const exists = current.some((m) => m.id === message.message.id);
          if (exists) {
            return current.map((m) =>
              m.id === message.message.id ? message.message : m,
            );
          }
          return [...current, message.message].slice(-100);
        });
      }
      if (message.type === "AGENT_CHAT_STREAM_DELTA") {
        setChatMessages((current) =>
          current.map((m) =>
            m.id === message.messageId
              ? {
                  ...m,
                  content: `${m.content}${message.delta}`,
                  streaming: message.done ? false : true,
                }
              : m,
          ),
        );
      }
      if (message.type === "AGENT_CHAT_CLEARED") {
        setChatMessages([]);
      }
      if (message.type === "AGENT_THREADS_UPDATED") {
        setThreads(message.threads);
        setActiveThreadId(message.activeThreadId);
      }
      if (message.type === "AGENT_CONTEXT_PROMPT") {
        setView("chat");
        setIncomingPrompt({
          id: createId("ctx"),
          prompt: message.prompt,
          selection: message.selection,
          autoSend: message.autoSend,
        });
        if (message.selection) {
          setIncomingSelection(message.selection);
        }
      }
      if (message.type === "AGENT_STATUS") {
        setRunning(message.running);
        if (!message.running) {
          setWaitingForModel(false);
          setModelRetryStatus(undefined);
          setWorkers([]);
        }
      }
      if (message.type === "AGENT_MODEL_STATUS") {
        setWaitingForModel(message.waiting);
      }
      if (message.type === "AGENT_MODEL_RETRY_STATUS") {
        setModelRetryStatus(message.status || undefined);
      }
      if (message.type === "AGENT_WORKERS_UPDATE") {
        setWorkers(message.workers || []);
      }
      if (message.type === "USAGE_UPDATE") {
        setUsage(message.usage);
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    const storageListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName === "local" && changes[RUN_REPORTS_KEY]) {
        void loadRunReports().then(setReports);
      }
    };
    chrome.storage.onChanged.addListener(storageListener);
    return () => {
      chrome.runtime.onMessage.removeListener(listener);
      chrome.storage.onChanged.removeListener(storageListener);
    };
  }, []);

  useEffect(() => {
    if (!running) {
      return;
    }

    const intervalId = window.setInterval(() => {
      void sendBackgroundMessage({ type: "SIDEPANEL_GET_STATE" })
        .then((state) => {
          if (!isAgentState(state)) {
            return;
          }
          setWaitingForModel(state.waitingForModel || false);
          setModelRetryStatus(state.modelRetryStatus);
          setLogs(filterHiddenActionLogs(state.logs));
          setChatMessages(state.chatMessages || []);
          setUsage(state.usage || createEmptyUsageSnapshot());
          setWorkers(state.workers || []);
          if (!state.running) {
            setRunning(false);
          }
        })
        .catch(() => undefined);
    }, AGENT_STATE_RECONCILE_INTERVAL_MS);

    return () => window.clearInterval(intervalId);
  }, [running]);

  const isConfigured = useMemo(
    () => hasRequiredCredentials(settings),
    [settings],
  );
  const theme = settings.theme;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  async function handleSaveSettings() {
    await saveSettings(settings);
    setNotice("Settings saved.");
    window.setTimeout(() => setNotice(undefined), 1800);
  }

  async function handleToggleTheme() {
    const nextSettings: AgentSettings = {
      ...settings,
      theme: settings.theme === "dark" ? "light" : "dark"
    };
    setSettings(nextSettings);
    await saveSettings(nextSettings);
  }

  async function handleRun(task: string, options?: ChatSendOptions) {
    setNotice(undefined);
    const response = await sendBackgroundMessage({ type: "SIDEPANEL_RUN_TASK", task, settings, options });
    const error = getResponseError(response);
    if (error) {
      setNotice(error);
      throw new Error(error);
    }
  }

  async function handleChat(message: string, options?: ChatSendOptions) {
    setNotice(undefined);
    const response = await sendBackgroundMessage({ type: "SIDEPANEL_SEND_CHAT", message, settings, options });
    const error = getResponseError(response);
    if (error) {
      setNotice(error);
      throw new Error(error);
    }
  }

  async function handleListOpenTabs(): Promise<OpenTabInfo[]> {
    const res = await sendBackgroundMessage({ type: "SIDEPANEL_LIST_OPEN_TABS" });
    if (res && typeof res === "object" && "tabs" in res && Array.isArray(res.tabs)) {
      return res.tabs as OpenTabInfo[];
    }
    return [];
  }

  async function handleGetPageSelection(): Promise<PageSelectionInfo | null> {
    const res = await sendBackgroundMessage({ type: "SIDEPANEL_GET_PAGE_SELECTION" });
    if (res && typeof res === "object" && "selection" in res) {
      return (res.selection as PageSelectionInfo | null) || null;
    }
    return null;
  }

  async function handleSelectThread(threadId: string) {
    const res = await sendBackgroundMessage({ type: "SIDEPANEL_SELECT_THREAD", threadId });
    if (res && typeof res === "object") {
      const data = res as { activeThreadId?: string; threads?: ChatThread[]; chatMessages?: AgentChatMessage[] };
      if (data.threads) setThreads(data.threads);
      if (data.activeThreadId) setActiveThreadId(data.activeThreadId);
      if (data.chatMessages) setChatMessages(data.chatMessages);
    }
  }

  async function handleCreateThread() {
    const res = await sendBackgroundMessage({ type: "SIDEPANEL_CREATE_THREAD" });
    if (res && typeof res === "object") {
      const data = res as { activeThreadId?: string; threads?: ChatThread[]; chatMessages?: AgentChatMessage[] };
      if (data.threads) setThreads(data.threads);
      if (data.activeThreadId) setActiveThreadId(data.activeThreadId);
      setChatMessages(data.chatMessages || []);
    }
  }

  async function handleRenameThread(threadId: string, title: string) {
    const res = await sendBackgroundMessage({ type: "SIDEPANEL_RENAME_THREAD", threadId, title });
    if (res && typeof res === "object" && "threads" in res && Array.isArray(res.threads)) {
      setThreads(res.threads as ChatThread[]);
    }
  }

  async function handleDeleteThread(threadId: string) {
    const res = await sendBackgroundMessage({ type: "SIDEPANEL_DELETE_THREAD", threadId });
    if (res && typeof res === "object") {
      const data = res as { activeThreadId?: string; threads?: ChatThread[]; chatMessages?: AgentChatMessage[] };
      if (data.threads) setThreads(data.threads);
      if (data.activeThreadId) setActiveThreadId(data.activeThreadId);
      if (data.chatMessages) setChatMessages(data.chatMessages);
    }
  }

  async function handleStop() {
    await sendBackgroundMessage({ type: "SIDEPANEL_STOP_TASK" });
  }

  async function handleStopWorker(workerId: string) {
    await sendBackgroundMessage({ type: "SIDEPANEL_STOP_WORKER", workerId });
  }

  async function handleFocusWorkerTab(tabId: number) {
    await sendBackgroundMessage({ type: "SIDEPANEL_FOCUS_TAB", tabId });
  }

  async function handleTestConnection(candidateSettings: AgentSettings, target?: "jev"): Promise<{ latencyMs: number }> {
    const response = await sendBackgroundMessage({
      type: "SIDEPANEL_TEST_MODEL_CONNECTION",
      settings: candidateSettings,
      target,
    });
    if (isConnectionTestSuccess(response)) {
      return { latencyMs: response.latencyMs };
    }
    throw new Error(getResponseError(response) || "Could not test the model connection.");
  }

  async function handleClearChat() {
    await sendBackgroundMessage({ type: "SIDEPANEL_CLEAR_CHAT" });
    setChatMessages([]);
  }

  async function handleRerun(task: string) {
    setView("chat");
    await handleRun(task);
  }

  async function handleDeleteRun(runId: string) {
    setReports(await deleteRunReport(runId));
  }

  async function handleClearRuns() {
    await clearRunReports();
    setReports([]);
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand-line">
          <span className="brand-mark" aria-hidden="true">
            BA
          </span>
          <h1>BYOK Agent</h1>
          <p className="status-pill">
            <span className={`status-dot ${running ? "running" : isConfigured ? "ready" : "needs-settings"}`} />
            {running ? "Running" : isConfigured ? "Ready" : "Needs setup"}
          </p>
        </div>
        <div className="top-actions">
          <button
            type="button"
            className="header-icon-button theme-toggle"
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            onClick={() => void handleToggleTheme()}
          >
            {theme === "dark" ? <Sun /> : <Moon />}
          </button>
          <button
            type="button"
            className="header-icon-button more-button"
            aria-label="Open settings"
            title="Open settings"
            onClick={() => setView("settings")}
          >
            <MoreVertical />
          </button>
        </div>
      </header>

      <nav className="tabs" aria-label="Side panel views">
        <button type="button" className={view === "chat" ? "active" : ""} onClick={() => setView("chat")}>
          <MessageCircle aria-hidden="true" />
          <span>Chat</span>
        </button>
        <button type="button" className={view === "history" ? "active" : ""} onClick={() => setView("history")}>
          <HistoryIcon aria-hidden="true" />
          <span>History</span>
        </button>
        <button type="button" className={view === "console" ? "active" : ""} onClick={() => setView("console")}>
          <SquareTerminal aria-hidden="true" />
          <span>Console</span>
        </button>
        <button type="button" className={view === "settings" ? "active" : ""} onClick={() => setView("settings")}>
          <SlidersHorizontal aria-hidden="true" />
          <span>Settings</span>
        </button>
      </nav>

      {notice ? <div className="notice">{notice}</div> : null}

      <div className={`view-scroll ${view}-view`}>
        {view === "chat" ? (
          <ChatPanel
            messages={chatMessages}
            threads={threads}
            activeThreadId={activeThreadId}
            currentLog={logs[logs.length - 1]}
            workers={workers}
            running={running}
            waitingForModel={waitingForModel}
            modelRetryStatus={modelRetryStatus}
            disabled={!isConfigured}
            model={settings.model}
            synthesisModel={settings.synthesisModel}
            jevMode={settings.jev?.mode}
            hasJevKey={Boolean(settings.jev?.apiKey.trim())}
            incomingSelection={incomingSelection}
            incomingPrompt={incomingPrompt}
            onClearIncomingSelection={() => setIncomingSelection(undefined)}
            onListOpenTabs={handleListOpenTabs}
            onGetPageSelection={handleGetPageSelection}
            onSelectThread={handleSelectThread}
            onCreateThread={handleCreateThread}
            onRenameThread={handleRenameThread}
            onDeleteThread={handleDeleteThread}
            onSend={handleChat}
            onRerun={handleChat}
            onStop={handleStop}
            onStopWorker={handleStopWorker}
            onFocusWorkerTab={handleFocusWorkerTab}
            onClear={handleClearChat}
          />
        ) : view === "history" ? (
          <RunHistory
            reports={reports}
            running={running}
            onRerun={handleRerun}
            onDelete={handleDeleteRun}
            onClear={handleClearRuns}
          />
        ) : view === "console" ? (
          <>
            <UsageDashboard usage={usage} />
            <ActionLog logs={logs} />
          </>
        ) : (
          <SettingsPanel
            settings={settings}
            onChange={setSettings}
            onSave={handleSaveSettings}
            onTestConnection={handleTestConnection}
          />
        )}
      </div>
    </main>
  );
}

function sendBackgroundMessage(message: SidePanelToBackgroundMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve(response);
    });
  });
}

function isAgentState(value: unknown): value is {
  running: boolean;
  waitingForModel?: boolean;
  modelRetryStatus?: ModelRetryStatus;
  logs: AgentLogEntry[];
  chatMessages?: AgentChatMessage[];
  threads?: ChatThread[];
  activeThreadId?: string;
  usage?: AgentUsageSnapshot;
  workers?: ParallelWorkerStatus[];
} {
  return value !== null && typeof value === "object" && "running" in value && "logs" in value;
}

function isConnectionTestSuccess(value: unknown): value is { ok: true; latencyMs: number } {
  return value !== null &&
    typeof value === "object" &&
    "ok" in value &&
    value.ok === true &&
    "latencyMs" in value &&
    typeof value.latencyMs === "number";
}

function getResponseError(value: unknown): string | undefined {
  return value !== null && typeof value === "object" && "error" in value && typeof value.error === "string"
    ? value.error
    : undefined;
}

function filterHiddenActionLogs(logs: AgentLogEntry[]): AgentLogEntry[] {
  return logs.filter((entry) => !isHiddenActionLog(entry.message));
}

function isHiddenActionLog(message: string): boolean {
  return (
    message.startsWith("Prompt sent to AI") ||
    /This page appears to be an assessment|Waiting for|model marked this action as high risk|This looks like a quiz|This looks like a payment/i.test(
      message
    )
  );
}

function createEmptyUsageSnapshot(): AgentUsageSnapshot {
  return {
    requestCount: 0,
    successfulRequestCount: 0,
    cacheHitRequestCount: 0,
    promptTokens: 0,
    cachedPromptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    totalLatencyMs: 0,
    costConfigured: false
  };
}
