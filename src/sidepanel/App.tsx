import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Moon,
  SquareTerminal,
  Sun
} from "lucide-react";
import { DEFAULT_SETTINGS, hasRequiredCredentials } from "../shared/defaults";
import { createId } from "../shared/ids";
import {
  RUN_REPORTS_KEY,
  clearRunReports,
  deleteRunReport,
  applyConfigurationProfile,
  loadConfigurationProfiles,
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
  SidePanelToBackgroundMessage,
  WindowScoped
} from "../shared/types";
import { ActionLog } from "./components/ActionLog";
import { FormReview } from "./components/FormReview";
import { ChatPanel } from "./components/ChatPanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { UsageDashboard } from "./components/UsageDashboard";
import { RunHistory } from "./components/RunHistory";
import { connectModelTransport } from "./modelTransport";
import { getPanelWindowId, isForThisWindow } from "./panelWindow";
import { useActivePage } from "./useActivePage";

type View = "chat" | "history" | "settings";
const AGENT_STATE_RECONCILE_INTERVAL_MS = 10_000;

export function App() {
  const [view, setView] = useState<View>("chat");
  const [profiles, setProfiles] = useState<Awaited<ReturnType<typeof loadConfigurationProfiles>>>([]);
  const [setup, setSetup] = useState(false);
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
  const page = useActivePage();

  useEffect(() => connectModelTransport(), []);

  useEffect(() => {
    void loadSettings().then(saved => {
      setSettings(saved);
      if (!hasRequiredCredentials(saved)) {
        setSetup(true);
        setView("settings");
      }
    });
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

    const listener = (message: WindowScoped<BackgroundToSidePanelMessage>) => {
      if (!isForThisWindow(message.windowId)) return;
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
        // Another window can change the chat that is open here.
        const active = message.threads.find((thread) => thread.id === message.activeThreadId);
        if (active) setChatMessages(active.messages);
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

  useEffect(() => {
    if (view === "chat") void loadConfigurationProfiles().then(setProfiles);
  }, [view]);

  const isConfigured = useMemo(
    () => hasRequiredCredentials(settings),
    [settings],
  );
  const theme = settings.theme;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const [reviews, setReviews] = useState<{
    origin: string;
    label: string;
    fields: string[];
    respond: (approved: boolean) => void;
  }[]>([]);

  useEffect(() => {
    const pending = new Set<(approved: boolean) => void>();
    function review(message: { type: string; origin: string; label: string; fields: string[] },
      sender: chrome.runtime.MessageSender, respond: (approved: boolean) => void) {
      if (message.type !== "FORM_REVIEW" || !sender.tab || !isForThisWindow(sender.tab.windowId)) return false;
      const finish = (approved: boolean) => {
        if (!pending.delete(finish)) return;
        respond(approved);
        setReviews(queue => queue.filter(item => item.respond !== finish));
      };
      pending.add(finish);
      setView("chat");
      setReviews(queue => [...queue, { ...message, respond: finish }]);
      return true;
    }
    chrome.runtime.onMessage.addListener(review);
    return () => {
      chrome.runtime.onMessage.removeListener(review);
      pending.forEach(finish => finish(false));
    };
  }, []);

  useEffect(() => {
    if (!running) reviews.forEach(item => item.respond(false));
  }, [running, reviews]);

  const [dirty, setDirty] = useState(false);
  const [savedSettings, setSavedSettings] = useState<AgentSettings>();
  const canSave = isConfigured && Boolean(settings.model.trim());
  const saveStatus = !dirty || setup ? ""
    : savedSettings === settings ? "Saved"
      : canSave ? "Saving…"
        : "Not saved yet: the connection is incomplete";
  useEffect(() => {
    if (!dirty || setup || !canSave) return;
    const timer = window.setTimeout(() => {
      void saveSettings(settings)
        .then(() => setSavedSettings(settings))
        .catch(error => setNotice(String(error)));
    }, 650);
    return () => window.clearTimeout(timer);
  }, [dirty, settings, canSave, setup]);

  async function handleSaveSettings() {
    await saveSettings(settings);
    setDirty(false);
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
    setNotice(getResponseError(res));
    if (res && typeof res === "object") {
      const data = res as { activeThreadId?: string; threads?: ChatThread[]; chatMessages?: AgentChatMessage[] };
      if (data.threads) setThreads(data.threads);
      if (data.activeThreadId) setActiveThreadId(data.activeThreadId);
      if (data.chatMessages) setChatMessages(data.chatMessages);
    }
  }

  async function handleStop() {
    reviews.forEach(item => item.respond(false));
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
    const error = getResponseError(await sendBackgroundMessage({ type: "SIDEPANEL_CLEAR_CHAT" }));
    setNotice(error);
    if (!error) setChatMessages([]);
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
      {/* The chat has a visible header of its own. */}
      {view === "chat" ? <h1 className="sr-only">Browser agent</h1> : <header className="topbar">
        <div className="brand-line">
          {!setup && <button type="button" className="header-icon-button" aria-label="Chat" title="Back to the chat" onClick={() => setView("chat")}><ArrowLeft /></button>}
          <h1>{setup ? "Welcome" : view === "settings" ? "Settings" : "Past tasks"}</h1>
          {view === "settings" && <span className="save-status" role="status">{saveStatus}</span>}
        </div>
        {view === "settings" && <div className="top-actions">
          <button
            type="button"
            className="header-icon-button theme-toggle"
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            onClick={() => void handleToggleTheme()}
          >
            {theme === "dark" ? <Sun /> : <Moon />}
          </button>
        </div>}
      </header>}

      {reviews[0] && <FormReview
        {...reviews[0]}
        onCancel={() => void handleStop()}
        onSend={() => reviews[0].respond(true)}
      />}
      {notice ? <div className="notice">{notice}</div> : null}

      <div className="view-scroll chat-view" hidden={view !== "chat"}>
        <ChatPanel
          visible={view === "chat"}
          profiles={profiles}
          onChooseProfile={async id => {
            const profile = profiles.find(item => item.id === id);
            if (!profile) return;
            const next = applyConfigurationProfile(settings, profile);
            await saveSettings(next);
            setSettings(next);
            setSetup(false);
          }}
          onOpenSettings={() => setView("settings")}
          onOpenHistory={() => setView("history")}
          page={page}
          logs={logs}
          reviewing={reviews.length > 0}
          reports={reports}
          messages={chatMessages}
          threads={threads}
          activeThreadId={activeThreadId}
          workers={workers}
          running={running}
          waitingForModel={waitingForModel}
          modelRetryStatus={modelRetryStatus}
          disabled={setup || !isConfigured}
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
        {(logs.length > 0 || usage.requestCount > 0) && (
          <details className="task-log">
            <summary><SquareTerminal /> Activity log and usage</summary>
            <UsageDashboard usage={usage} />
            <ActionLog logs={logs} />
          </details>
        )}
      </div>
      {view !== "chat" && <div className={`view-scroll ${view}-view`}>
        {view === "history" ? (
          <RunHistory
            threads={threads}
            onOpenThread={async id => {
              await handleSelectThread(id);
              setView("chat");
            }}
            reports={reports}
            running={running}
            onRerun={handleRerun}
            onDelete={handleDeleteRun}
            onClear={handleClearRuns}
          />
        ) : (
          <>
          {setup && <div className="setup-intro">
            <h2>Connect your AI model</h2>
            <p>The agent works through your own AI account. Choose the provider and paste an API key. You only do this once.</p>
          </div>}
          <SettingsPanel
            setup={setup}
            settings={settings}
            onChange={next => {
              setDirty(true);
              setSettings(next);
            }}
            onSave={async () => {
              await handleSaveSettings();
              setSetup(false);
              setView("chat");
            }}
            onTestConnection={handleTestConnection}
          />
          </>
        )}
      </div>}
    </main>
  );
}

function sendBackgroundMessage(message: SidePanelToBackgroundMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const scoped: WindowScoped<SidePanelToBackgroundMessage> = { ...message, windowId: getPanelWindowId() };
    chrome.runtime.sendMessage(scoped, (response) => {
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
