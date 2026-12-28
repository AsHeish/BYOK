import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import {
  AtSign,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Ellipsis,
  History as HistoryIcon,
  Globe,
  Image as ImageIcon,
  Info,
  MessageSquarePlus,
  Paperclip,
  Pencil,
  Plus,
  Quote,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
  User,
  X,
} from "lucide-react";
import {
  DEFAULT_CHAT_SUGGESTIONS,
  MAX_CHAT_SUGGESTIONS,
  MAX_CHAT_SUGGESTION_CHARS,
  MAX_STAGED_FILES,
} from "../../shared/defaults";
import { MAX_STAGED_UPLOAD_BYTES, formatFileSize } from "../../shared/fileData";
import { createId } from "../../shared/ids";
import {
  addStagedUploadFile,
  CHAT_SUGGESTIONS_KEY,
  loadChatSuggestions,
  loadStagedUploadFiles,
  loadTaskDraft,
  removeStagedUploadFile,
  resetChatSuggestions,
  saveChatSuggestions,
  saveTaskDraft,
} from "../../shared/storage";
import type {
  AgentChatAttachment,
  AgentChatMessage,
  AgentLogEntry,
  AiConfigurationProfile,
  ChatSendOptions,
  ChatThread,
  JevSettings,
  ModelRetryStatus,
  OpenTabInfo,
  PageSelectionInfo,
  ParallelWorkerStatus,
  RunReport,
  StagedUploadFile,
} from "../../shared/types";
import { RUN_STATUS_LABELS, formatDuration, getRunSteps } from "../runText";
import type { ActivePage } from "../useActivePage";
import { ConfirmButton } from "./ConfirmButton";
import { StepList } from "./StepList";
import { FileStagingPanel, readFileAsDataUrl } from "./FileStagingPanel";
import { Markdown } from "./Markdown";

interface ChatPanelProps {
  /** False while another view covers the chat. */
  visible?: boolean;
  profiles?: AiConfigurationProfile[];
  onChooseProfile?: (id: string) => Promise<void>;
  onOpenSettings?: () => void;
  onOpenHistory?: () => void;
  page?: ActivePage;
  logs?: AgentLogEntry[];
  reports?: RunReport[];
  messages: AgentChatMessage[];
  threads?: ChatThread[];
  activeThreadId?: string;
  workers?: ParallelWorkerStatus[];
  running: boolean;
  /** True while a form waits for the user's approval. */
  reviewing?: boolean;
  waitingForModel: boolean;
  modelRetryStatus?: ModelRetryStatus;
  disabled: boolean;
  model: string;
  synthesisModel?: string;
  jevMode?: JevSettings["mode"];
  hasJevKey?: boolean;
  incomingSelection?: PageSelectionInfo;
  incomingPrompt?: { id: string; prompt: string; selection?: PageSelectionInfo; autoSend?: boolean };
  onClearIncomingSelection?: () => void;
  onListOpenTabs?: () => Promise<OpenTabInfo[]>;
  onGetPageSelection?: () => Promise<PageSelectionInfo | null>;
  onSelectThread?: (threadId: string) => Promise<void>;
  onCreateThread?: () => Promise<void>;
  onRenameThread?: (threadId: string, title: string) => Promise<void>;
  onDeleteThread?: (threadId: string) => Promise<void>;
  onSend: (message: string, options?: ChatSendOptions) => Promise<void>;
  onRerun: (message: string, options?: ChatSendOptions) => Promise<void>;
  onStop: () => Promise<void>;
  onStopWorker?: (workerId: string) => Promise<void>;
  onFocusWorkerTab?: (tabId: number) => Promise<void>;
  onClear: () => Promise<void>;
}

// Errors that a change in Settings can fix.
const CONNECTION_PROBLEM = /\bAPI key\b|\bmodel name\b|\b40[134]\b|\bprovider rejected\b/i;

export function ChatPanel({
  visible = true,
  profiles = [],
  onChooseProfile,
  onOpenSettings,
  onOpenHistory,
  page,
  logs = [],
  reports = [],
  messages,
  threads = [],
  activeThreadId,
  workers = [],
  running,
  reviewing = false,
  waitingForModel,
  modelRetryStatus,
  disabled,
  model,
  synthesisModel,
  jevMode = "off",
  hasJevKey = false,
  incomingSelection,
  incomingPrompt,
  onClearIncomingSelection,
  onListOpenTabs,
  onGetPageSelection,
  onSelectThread,
  onCreateThread,
  onRenameThread,
  onDeleteThread,
  onSend,
  onRerun,
  onStop,
  onStopWorker,
  onFocusWorkerTab,
  onClear,
}: ChatPanelProps) {
  const jevActive = jevMode !== "off" && hasJevKey;
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [stagedFiles, setStagedFiles] = useState<StagedUploadFile[] | undefined>();
  const [pastedImages, setPastedImages] = useState<AgentChatAttachment[]>([]);
  const [selectedTabs, setSelectedTabs] = useState<OpenTabInfo[]>([]);
  const [openTabs, setOpenTabs] = useState<OpenTabInfo[]>([]);
  const [tabPickerOpen, setTabPickerOpen] = useState(false);
  const [tabFilter, setTabFilter] = useState("");
  const [selectionContext, setSelectionContext] = useState<PageSelectionInfo | undefined>(
    incomingSelection,
  );
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [dropNotice, setDropNotice] = useState<string | undefined>();
  const [renamingThread, setRenamingThread] = useState(false);
  const [showIdeas, setShowIdeas] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const threadRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const draftChangedRef = useRef(false);
  const handledPromptIdRef = useRef<string | undefined>();

  useEffect(() => {
    let mounted = true;
    void loadTaskDraft()
      .then((value) => {
        if (mounted && !draftChangedRef.current) {
          setDraft(value);
        }
      })
      .catch(() => undefined);
    void loadStagedUploadFiles()
      .then((files) => {
        if (mounted) setStagedFiles(files);
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    if (incomingSelection) {
      setSelectionContext(incomingSelection);
    }
  }, [incomingSelection]);

  useEffect(() => {
    if (!incomingPrompt || handledPromptIdRef.current === incomingPrompt.id) {
      return;
    }
    handledPromptIdRef.current = incomingPrompt.id;
    if (incomingPrompt.selection) {
      setSelectionContext(incomingPrompt.selection);
    }
    if (incomingPrompt.prompt) {
      if (incomingPrompt.autoSend && !disabled && !busy && !running) {
        void onSend(incomingPrompt.prompt, {
          selection: incomingPrompt.selection,
          threadId: activeThreadId,
        });
        setSelectionContext(undefined);
        onClearIncomingSelection?.();
      } else {
        updateDraft(incomingPrompt.prompt);
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    } else {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [incomingPrompt, disabled, busy, running, activeThreadId]);

  const [copiedId, setCopiedId] = useState<string>();
  async function copyResult(message: AgentChatMessage) {
    await navigator.clipboard.writeText(message.content);
    setCopiedId(message.id);
    window.setTimeout(() => setCopiedId((current) => current === message.id ? undefined : current), 1500);
  }

  const lastMessage = messages.at(-1);
  const lastReport = reports.find((report) => report.id === lastMessage?.runId);

  useEffect(() => {
    if (!visible) return;
    threadRef.current?.scrollTo({
      top: threadRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [
    messages.length,
    messages.at(-1)?.content.length,
    logs.at(-1)?.id,
    running,
    waitingForModel,
    modelRetryStatus?.attempt,
    lastReport?.endedAt,
    visible,
  ]);

  function updateDraft(value: string) {
    draftChangedRef.current = true;
    setDraft(value);
    void saveTaskDraft(value);
    const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(value);
    if (atMatch && onListOpenTabs) {
      setTabFilter(atMatch[1].toLowerCase());
      if (!tabPickerOpen) {
        void openTabPicker();
      }
    } else if (tabPickerOpen && !value.includes("@")) {
      setTabPickerOpen(false);
    }
  }

  async function openTabPicker() {
    if (!onListOpenTabs) return;
    setTabPickerOpen(true);
    try {
      const tabs = await onListOpenTabs();
      setOpenTabs(tabs);
    } catch {
      setOpenTabs([]);
    }
  }

  function toggleTabSelection(tab: OpenTabInfo) {
    setSelectedTabs((current) =>
      current.some((t) => t.tabId === tab.tabId)
        ? current.filter((t) => t.tabId !== tab.tabId)
        : [...current, tab].slice(0, 6),
    );
    // Clean trailing @query from draft when selected via @ mention
    if (/(?:^|\s)@[^\s@]*$/.test(draft)) {
      const cleaned = draft.replace(/(^|\s)@[^\s@]*$/, "$1");
      setDraft(cleaned);
      void saveTaskDraft(cleaned);
    }
    setTabPickerOpen(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  async function captureSelection() {
    if (!onGetPageSelection) return;
    const sel = await onGetPageSelection();
    if (sel?.text) {
      setSelectionContext(sel);
      setDropNotice(undefined);
    } else {
      setDropNotice("Highlight text on the page first, then click Quote.");
      window.setTimeout(() => setDropNotice(undefined), 2400);
    }
  }

  async function attachDroppedOrPastedFiles(files: File[], preferImageChat: boolean) {
    const nextImages: AgentChatAttachment[] = [];
    let latestStaged = stagedFiles || [];
    const errors: string[] = [];

    for (const file of files) {
      if (file.size > MAX_STAGED_UPLOAD_BYTES) {
        errors.push(`${file.name} exceeds ${formatFileSize(MAX_STAGED_UPLOAD_BYTES)}.`);
        continue;
      }
      const dataUrl = await readFileAsDataUrl(file);
      if (preferImageChat && file.type.startsWith("image/")) {
        if (pastedImages.length + nextImages.length >= 4) {
          errors.push("Up to 4 images can be attached per message.");
          continue;
        }
        nextImages.push({
          id: createId("img"),
          name: file.name || `pasted-image-${Date.now()}.png`,
          type: file.type || "image/png",
          dataUrl,
        });
      } else {
        if (latestStaged.length >= MAX_STAGED_FILES) {
          errors.push(`Up to ${MAX_STAGED_FILES} files can be staged.`);
          continue;
        }
        latestStaged = await addStagedUploadFile({
          id: createId("file"),
          name: file.name,
          type: file.type || "application/octet-stream",
          size: file.size,
          dataUrl,
          createdAt: Date.now(),
        });
      }
    }

    if (nextImages.length > 0) {
      setPastedImages((prev) => [...prev, ...nextImages].slice(0, 4));
    }
    if (latestStaged !== stagedFiles) {
      setStagedFiles(latestStaged);
    }
    if (errors.length > 0) {
      setDropNotice(errors.join(" "));
      window.setTimeout(() => setDropNotice(undefined), 3000);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(event.clipboardData?.items || []);
    const imageFiles = items
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    if (imageFiles.length > 0) {
      event.preventDefault();
      void attachDroppedOrPastedFiles(imageFiles, true);
    }
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      setIsDraggingOver(true);
    }
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsDraggingOver(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDraggingOver(false);
    const files = Array.from(event.dataTransfer.files || []);
    if (files.length > 0) {
      void attachDroppedOrPastedFiles(files, true);
    }
  }

  function useStarter(value: string) {
    updateDraft(value);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  async function answer(text: string) {
    setBusy(true);
    try {
      await onSend(text, { threadId: activeThreadId });
    } catch {
      updateDraft(text);
    } finally {
      setBusy(false);
    }
  }

  async function sendMessage() {
    const message = draft.trim();
    // A new message would cancel the running task, so that takes the Stop button.
    if (!message || disabled || busy || running) {
      return;
    }

    const sendOptions: ChatSendOptions = {
      threadId: activeThreadId,
      ...(selectedTabs.length > 0
        ? { tabIds: selectedTabs.map((t) => t.tabId) }
        : {}),
      ...(selectionContext ? { selection: selectionContext } : {}),
      ...(pastedImages.length > 0 ? { images: pastedImages } : {}),
    };

    setBusy(true);
    updateDraft("");
    setTabPickerOpen(false);
    const prevImages = pastedImages;
    const prevTabs = selectedTabs;
    const prevSelection = selectionContext;
    setPastedImages([]);
    setSelectedTabs([]);
    setSelectionContext(undefined);
    onClearIncomingSelection?.();
    try {
      await onSend(message, sendOptions);
    } catch {
      updateDraft(message);
      setPastedImages(prevImages);
      setSelectedTabs(prevTabs);
      setSelectionContext(prevSelection);
    } finally {
      setBusy(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape" && tabPickerOpen) {
      event.preventDefault();
      setTabPickerOpen(false);
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    void sendMessage();
  }

  const addMenu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function closeMenu(event: PointerEvent) {
      for (const menu of [addMenu.current, threadMenu.current]) {
        if (menu && !menu.contains(event.target as Node)) menu.open = false;
      }
    }
    document.addEventListener("pointerdown", closeMenu);
    return () => document.removeEventListener("pointerdown", closeMenu);
  }, []);

  const threadMenu = useRef<HTMLDetailsElement>(null);
  function closeThreadMenu() {
    if (threadMenu.current) threadMenu.current.open = false;
  }

  const waitsForAnswer = !running && lastMessage?.kind === "question";
  const runId = messages.filter((message) => message.role === "user").at(-1)?.runId;
  const steps = logs.filter((entry) => runId && entry.runId === runId);

  const activeThread = threads.find((t) => t.id === activeThreadId);
  const filteredOpenTabs = openTabs.filter((tab) => {
    if (!tabFilter) return true;
    return (
      tab.title.toLowerCase().includes(tabFilter) ||
      tab.url.toLowerCase().includes(tabFilter)
    );
  });

  async function commitRename() {
    if (activeThread && renameDraft.trim() && onRenameThread) {
      await onRenameThread(activeThread.id, renameDraft.trim());
    }
    setRenamingThread(false);
  }

  return (
    <section
      className={`chat-workspace ${isDraggingOver ? "is-drag-over" : ""}`}
      aria-label="Agent chat"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <header className="chat-header">
        <div className="chat-thread-bar">
          {threads.length > 0 && onSelectThread ? (
            renamingThread && activeThread ? (
              <input
                className="thread-rename-input"
                aria-label="Rename chat thread"
                value={renameDraft}
                autoFocus
                onChange={(event) => setRenameDraft(event.target.value)}
                onBlur={() => void commitRename()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void commitRename();
                  if (event.key === "Escape") setRenamingThread(false);
                }}
              />
            ) : (
              <select
                className="thread-select"
                aria-label="Task title"
                value={activeThreadId || threads[0]?.id || ""}
                disabled={running}
                onChange={(event) => void onSelectThread(event.target.value)}
              >
                {threads.map((thread) => (
                  <option key={thread.id} value={thread.id}>
                    {thread.title}
                  </option>
                ))}
              </select>
            )
          ) : (
            <h2>New task</h2>
          )}
        </div>

        <div className="chat-header-actions">
          {onCreateThread ? (
            <button
              type="button"
              className="chat-header-btn"
              disabled={running}
              aria-label="New task"
              title="New task"
              onClick={() => void onCreateThread()}
            >
              <MessageSquarePlus aria-hidden="true" />
            </button>
          ) : null}
          {onOpenHistory ? (
            <button
              type="button"
              className="chat-header-btn"
              disabled={running}
              aria-label="Past tasks"
              title={running ? "Past tasks are available when this task ends" : "Past tasks"}
              onClick={onOpenHistory}
            >
              <HistoryIcon aria-hidden="true" />
            </button>
          ) : null}
          {messages.length > 0 && !running ? (
            <details className="attach-menu thread-menu" ref={threadMenu}
              onKeyDown={event => {
                if (event.key === "Escape") closeThreadMenu();
              }}>
              <summary className="chat-header-btn" aria-label="More for this chat" title="More for this chat">
                <Ellipsis aria-hidden="true" />
              </summary>
              <div className="menu-items">
                {activeThread && onRenameThread ? (
                  <button type="button" onClick={() => {
                    closeThreadMenu();
                    setRenameDraft(activeThread.title);
                    setRenamingThread(true);
                  }}>
                    <Pencil aria-hidden="true" />Rename
                  </button>
                ) : null}
                {threads.length > 1 && activeThread && onDeleteThread ? (
                  <ConfirmButton className="danger-item" confirmLabel="Click again to delete" onConfirm={() => {
                    closeThreadMenu();
                    void onDeleteThread(activeThread.id);
                  }}>
                    <Trash2 aria-hidden="true" />Delete chat
                  </ConfirmButton>
                ) : (
                  <ConfirmButton className="danger-item" confirmLabel="Click again to clear" onConfirm={() => {
                    closeThreadMenu();
                    void onClear();
                  }}>
                    <Trash2 aria-hidden="true" />Clear chat
                  </ConfirmButton>
                )}
              </div>
            </details>
          ) : null}
          {onOpenSettings ? (
            <button type="button" className="chat-header-btn" aria-label="Settings" title="Settings" onClick={onOpenSettings}>
              <Settings aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </header>

      <div className="chat-thread" ref={threadRef} aria-live="polite">
        {!messages.length && !running && <>
          <WelcomeMessage />
          <ChatSuggestions manage={false} hasMessages={false} running={running} onSelect={useStarter} />
        </>}
        {messages.map((message, index) => {
          const report = message.role === "assistant" && message.runId && messages[index + 1]?.runId !== message.runId
            ? reports.find(item => item.id === message.runId && item.endedAt)
            : undefined;
          const steps = report ? getRunSteps(report) : [];
          const failedTask = message.kind === "error" && message === messages.at(-1)
            ? report?.task || messages.find(item => item.runId === message.runId && item.role === "user")?.content
            : undefined;
          return (
            <div className="task-entry" key={message.id}>
              <ChatMessage
                message={message}
                hideTime={Boolean(report)}
                copied={copiedId === message.id}
                onCopy={() => void copyResult(message)}
                rerunDisabled={disabled || running || busy}
                onRerun={onRerun}
              />
              {message === messages.at(-1) && !running && message.kind === "question" &&
                message.suggestions?.map((suggestion, index) => (
                  <button type="button" className="answer-choice" key={index} disabled={disabled || busy}
                    onClick={() => void answer(suggestion)}>{suggestion}</button>
                ))}
              {report?.endedAt && (
                <details className="task-summary">
                  <summary>
                    {RUN_STATUS_LABELS[report.status]}
                    {" · "}{formatDuration(report.endedAt - report.startedAt)}
                    {steps.length > 0 && ` · ${steps.length} ${steps.length === 1 ? "step" : "steps"}`}
                  </summary>
                  {steps.length > 0 && <ol>{steps.map((step, index) => <li key={index}>{step}</li>)}</ol>}
                  <p>
                    {report.usage.totalTokens.toLocaleString()} tokens used
                    {report.usage.estimatedCostUsd != null && `, about $${report.usage.estimatedCostUsd.toFixed(4)}`}
                  </p>
                  <button type="button" className="answer-choice" onClick={() => {
                    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
                    const link = document.createElement("a");
                    link.href = url;
                    link.download = "task-report.json";
                    link.click();
                    URL.revokeObjectURL(url);
                  }}>Export report</button>
                </details>
              )}
              {message === lastMessage && message.role === "user" && !running && lastReport?.status === "stopped" && (
                <p className="task-stopped" role="status">Stopped. The page is as the agent left it.</p>
              )}
              {failedTask && !running && (
                <button type="button" className="answer-choice" disabled={disabled || busy}
                  onClick={() => void onRerun(failedTask, { retryRunId: message.runId })}>
                  Continue from this page
                </button>
              )}
              {message.kind === "error" && message === lastMessage && !running && onOpenSettings &&
                CONNECTION_PROBLEM.test(message.content) && (
                <button type="button" className="answer-choice" onClick={onOpenSettings}>Open Settings</button>
              )}
            </div>
          );
        })}
        {running && workers.length > 0 ? (
          <div className="worker-pill-strip" role="region" aria-label="Parallel tab workers">
            {workers.map((worker) => {
              const active = worker.status === "queued" || worker.status === "running";
              const canFocus = typeof worker.tabId === "number" && Boolean(onFocusWorkerTab);
              return (
                <div
                  key={worker.id}
                  className={`worker-pill is-${worker.status}`}
                  title={worker.lastMessage || worker.url}
                >
                  <button
                    type="button"
                    className="worker-pill-main"
                    disabled={!canFocus}
                    onClick={() => {
                      if (typeof worker.tabId === "number" && onFocusWorkerTab) {
                        void onFocusWorkerTab(worker.tabId);
                      }
                    }}
                  >
                    <span className="worker-pill-dot" aria-hidden="true" />
                    <span className="worker-pill-alias">{worker.tabAlias || "queued"}</span>
                    <span className="worker-pill-label">{worker.label}</span>
                    {worker.step > 0 ? (
                      <span className="worker-pill-step">
                        {worker.step}/{worker.maxSteps}
                      </span>
                    ) : null}
                  </button>
                  {active && onStopWorker ? (
                    <button
                      type="button"
                      className="worker-pill-stop"
                      aria-label={`Stop ${worker.label}`}
                      title={`Stop ${worker.label}`}
                      onClick={() => void onStopWorker(worker.id)}
                    >
                      <X aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {running ? (
          <StepList key={runId} steps={steps} status={
            reviewing ? "Waiting for your approval above"
              : waitingForModel ? (steps.length ? "Deciding what to do next…" : "Reading the page…")
                : "Working on the page…"
          } />
        ) : null}
        {running && modelRetryStatus ? <ModelRetryIndicator status={modelRetryStatus} /> : null}
      </div>

      {showIdeas && messages.length > 0 && !running ? (
        <ChatSuggestions manage={false} hasMessages={false} running={running} onSelect={(value) => {
          setShowIdeas(false);
          useStarter(value);
        }} />
      ) : null}

      {jevActive ? (
        <aside className="jev-chat-notice" role="note" aria-label="Jev capabilities">
          <Info aria-hidden="true" />
          <div>
            <strong>{`Jev ${jevMode === "shadow" ? "Shadow" : "Fast"} + LLM`}</strong>
            <p>
              {jevMode === "shadow"
                ? "Jev records action choices only; your LLM still performs all tasks."
                : "Jev chooses browser actions. Your configured LLM supplies missing field text or handles unsupported tasks, including summaries and research answers."}
            </p>
          </div>
        </aside>
      ) : null}

      <div className="chat-composer">
        {isDraggingOver ? (
          <div className="composer-drop-overlay" role="status">
            Drop images to ask about them, or files to stage for upload
          </div>
        ) : null}

        {selectionContext || selectedTabs.length > 0 || pastedImages.length > 0 || (stagedFiles && stagedFiles.length > 0) ? (
          <div className="composer-context-strip">
            {stagedFiles?.map((file) => (
              <span
                key={file.id}
                className="context-chip file-context-chip"
                title={`${file.name} · ${formatFileSize(file.size)}`}
              >
                <Paperclip aria-hidden="true" />
                <span>{file.name.slice(0, 28)}{file.name.length > 28 ? "…" : ""}</span>
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  onClick={() =>
                    void removeStagedUploadFile(file.id).then(setStagedFiles)
                  }
                >
                  <X aria-hidden="true" />
                </button>
              </span>
            ))}

            {selectionContext ? (
              <span className="context-chip selection-chip" title={selectionContext.text}>
                <Quote aria-hidden="true" />
                <span>“{selectionContext.text.slice(0, 48)}{selectionContext.text.length > 48 ? "…" : ""}”</span>
                <button
                  type="button"
                  aria-label="Remove page selection"
                  onClick={() => {
                    setSelectionContext(undefined);
                    onClearIncomingSelection?.();
                  }}
                >
                  <X aria-hidden="true" />
                </button>
              </span>
            ) : null}

            {selectedTabs.map((tab) => (
              <span key={tab.tabId} className="context-chip tab-chip" title={tab.url}>
                <AtSign aria-hidden="true" />
                <span>{tab.title.slice(0, 32)}{tab.title.length > 32 ? "…" : ""}</span>
                <button
                  type="button"
                  aria-label={`Remove ${tab.title}`}
                  onClick={() =>
                    setSelectedTabs((prev) => prev.filter((t) => t.tabId !== tab.tabId))
                  }
                >
                  <X aria-hidden="true" />
                </button>
              </span>
            ))}

            {pastedImages.map((img) => (
              <span key={img.id} className="context-chip image-chip" title={img.name}>
                <img src={img.dataUrl} alt={img.name} className="context-chip-thumb" />
                <span>{img.name.slice(0, 22)}</span>
                <button
                  type="button"
                  aria-label={`Remove ${img.name}`}
                  onClick={() =>
                    setPastedImages((prev) => prev.filter((item) => item.id !== img.id))
                  }
                >
                  <X aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        {tabPickerOpen ? (
          <div className="tab-picker-popover" role="listbox" aria-label="Attach open tabs">
            <div className="tab-picker-header">
              <span>Attach open tabs</span>
              <button
                type="button"
                aria-label="Close tab picker"
                onClick={() => setTabPickerOpen(false)}
              >
                <X aria-hidden="true" />
              </button>
            </div>
            {filteredOpenTabs.length === 0 ? (
              <p className="tab-picker-empty">No open http(s) tabs found.</p>
            ) : (
              <ul className="tab-picker-list">
                {filteredOpenTabs.map((tab) => {
                  const chosen = selectedTabs.some((t) => t.tabId === tab.tabId);
                  return (
                    <li key={tab.tabId}>
                      <button
                        type="button"
                        className={`tab-picker-item ${chosen ? "is-selected" : ""}`}
                        onClick={() => toggleTabSelection(tab)}
                      >
                        <span className="tab-picker-title">{tab.title}</span>
                        <small className="tab-picker-url">{tab.url}</small>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : null}

        {page && !running ? (
          <p className="composer-page">
            {page.host ? <>
              <Globe aria-hidden="true" />
              <span title={page.title}>{page.title || page.host}</span>
              {page.title && page.title !== page.host ? <small>{page.host}</small> : null}
            </> : <span>The agent can't work on this page. Open a website, or just ask a question.</span>}
          </p>
        ) : null}

        <div className="chat-composer-input">
          <label className="sr-only" htmlFor="chat-message">Message</label>
          <textarea
            ref={inputRef}
            id="chat-message"
            value={draft}
            rows={2}
            placeholder={
              running ? "You can write your next message now and send it when this task ends"
                : waitsForAnswer ? "Type your answer"
                  : messages.length ? "Ask for a change or a next step"
                    : "Describe a task or ask about this page"
            }
            disabled={busy}
            onChange={(event) => updateDraft(event.target.value)}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
          />
        </div>

        {dropNotice ? <p className="composer-drop-notice" role="status">{dropNotice}</p> : null}

        <div className="chat-composer-footer">
          <details className="attach-menu" ref={addMenu}
            onKeyDown={event => {
              if (event.key === "Escape") event.currentTarget.open = false;
            }}>
            <summary aria-label="Add context" title="Add files, tabs or selected text"><Plus /></summary>
            <div className="composer-tools" onClick={event => {
              if ((event.target as HTMLElement).closest("button") && addMenu.current) addMenu.current.open = false;
            }}>
              <FileStagingPanel
                disabled={busy}
                externalFiles={stagedFiles}
                onFilesChange={setStagedFiles}
                hideChips
              />
              {onListOpenTabs ? (
                <button
                  type="button"
                  className={`icon-button ${selectedTabs.length > 0 ? "has-file" : ""}`}
                  title="Attach open tabs (@tab)"
                  aria-label="Attach open tabs"
                  disabled={busy}
                  onClick={() => (tabPickerOpen ? setTabPickerOpen(false) : void openTabPicker())}
                >
                  <AtSign aria-hidden="true" />
                </button>
              ) : null}
              {onGetPageSelection ? (
                <button
                  type="button"
                  className={`icon-button ${selectionContext ? "has-file" : ""}`}
                  title="Attach highlighted text from active page"
                  aria-label="Attach page selection"
                  disabled={busy}
                  onClick={() => void captureSelection()}
                >
                  <Quote aria-hidden="true" />
                </button>
              ) : null}
              {messages.length > 0 && !running ? (
                <button type="button" className="icon-button" aria-label="Suggestions" onClick={() => setShowIdeas(!showIdeas)}>
                  <Sparkles aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </details>

          <label className="composer-model">
            <select aria-label="Model connection" value="" disabled={busy || running}
              onChange={event => {
                const id = event.target.value;
                if (id === "settings") onOpenSettings?.();
                else void onChooseProfile?.(id).catch(error => setDropNotice(String(error)));
              }}>
              <option value="" disabled>{jevActive ? "LLM: " : "Model: "}{model || "none"}</option>
              {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name} ({profile.model})</option>)}
              <option value="settings">Manage models…</option>
            </select>
            {synthesisModel && <span className="composer-model-secondary">{synthesisModel}</span>}
          </label>

          <button
            type="button"
            className={`composer-action ${running ? "stop-action" : "send-action"}`}
            disabled={!running && (disabled || busy || !draft.trim())}
            aria-label={running ? "Stop current task" : "Send message"}
            title={running ? "Stop current task" : "Send message"}
            onClick={() => running ? void onStop() : void sendMessage()}
          >
            {running ? <Square aria-hidden="true" /> : <Send aria-hidden="true" />}
          </button>
        </div>
      </div>

      {disabled ? <p className="inline-warning">{jevActive ? "Add an LLM API key in Settings. Jev cannot run alone." : "Add an API key in Settings."}</p> : null}
    </section>
  );
}

export function ModelRetryIndicator({ status }: { status: ModelRetryStatus }) {
  const nextAttempt = Math.min(status.attempt + 1, status.maxAttempts);
  return (
    <div className="model-retry-status" role="status" aria-label="Model request retry">
      <RotateCcw aria-hidden="true" />
      <span>
        <strong>{status.title || "Model timed out. Retrying request..."}</strong>
        <small>{status.message}</small>
      </span>
      <b>{nextAttempt}/{status.maxAttempts}</b>
    </div>
  );
}

export function ChatSuggestions({
  manage = true,
  hasMessages,
  running,
  onSelect,
}: {
  manage?: boolean;
  hasMessages: boolean;
  running: boolean;
  onSelect: (suggestion: string) => void;
}) {
  const [suggestions, setSuggestions] = useState<string[]>([...DEFAULT_CHAT_SUGGESTIONS]);
  const [drafts, setDrafts] = useState<string[]>([]);
  const [newSuggestion, setNewSuggestion] = useState("");
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(!hasMessages);
  const [saving, setSaving] = useState(false);
  const [resetOnSave, setResetOnSave] = useState(false);
  const [error, setError] = useState<string>();
  const hadMessagesRef = useRef(hasMessages);

  useEffect(() => {
    let mounted = true;
    const refresh = () => void loadChatSuggestions()
      .then((stored) => {
        if (mounted) {
          setSuggestions(stored);
        }
      })
      .catch(() => undefined);
    // The chat stays mounted while suggestions are edited in Settings.
    const onStorageChange = (changes: Record<string, unknown>) => {
      if (CHAT_SUGGESTIONS_KEY in changes) refresh();
    };
    refresh();
    chrome.storage.onChanged?.addListener(onStorageChange);
    return () => {
      mounted = false;
      chrome.storage.onChanged?.removeListener(onStorageChange);
    };
  }, []);

  useEffect(() => {
    const hadMessages = hadMessagesRef.current;
    hadMessagesRef.current = hasMessages;
    if (!hadMessages && hasMessages) {
      setExpanded(false);
      setEditing(false);
      setDrafts([]);
      setNewSuggestion("");
      setError(undefined);
    } else if (hadMessages && !hasMessages) {
      setExpanded(true);
    }
  }, [hasMessages]);

  function beginEditing() {
    setExpanded(true);
    setDrafts(suggestions);
    setNewSuggestion("");
    setResetOnSave(false);
    setError(undefined);
    setEditing(true);
  }

  function cancelEditing() {
    setDrafts([]);
    setNewSuggestion("");
    setResetOnSave(false);
    setError(undefined);
    setEditing(false);
  }

  function updateSuggestion(index: number, value: string) {
    setResetOnSave(false);
    setDrafts((current) => current.map((suggestion, suggestionIndex) => (
      suggestionIndex === index ? value : suggestion
    )));
  }

  function removeSuggestion(index: number) {
    setResetOnSave(false);
    setDrafts((current) => current.filter((_, suggestionIndex) => suggestionIndex !== index));
  }

  function addSuggestion() {
    const value = newSuggestion.replace(/\s+/g, " ").trim();
    if (!value || drafts.length >= MAX_CHAT_SUGGESTIONS || hasSuggestion(drafts, value)) {
      return;
    }
    setResetOnSave(false);
    setDrafts((current) => [...current, value]);
    setNewSuggestion("");
  }

  async function saveSuggestions() {
    setSaving(true);
    setError(undefined);
    try {
      const saved = resetOnSave
        ? await resetChatSuggestions()
        : await saveChatSuggestions(drafts);
      setSuggestions(saved);
      setResetOnSave(false);
      setEditing(false);
    } catch {
      setError("Could not save suggestions.");
    } finally {
      setSaving(false);
    }
  }

  function restoreDefaults() {
    setError(undefined);
    setDrafts([...DEFAULT_CHAT_SUGGESTIONS]);
    setNewSuggestion("");
    setResetOnSave(true);
  }

  const canAdd = Boolean(newSuggestion.trim()) &&
    drafts.length < MAX_CHAT_SUGGESTIONS &&
    !hasSuggestion(drafts, newSuggestion);

  return (
    <div className={`chat-suggestions ${editing ? "is-editing" : ""} ${expanded ? "is-expanded" : "is-collapsed"}`}>
      {manage ? <div className="chat-suggestions-header">
        <span><Sparkles aria-hidden="true" />Suggestions</span>
        <div className="chat-suggestion-actions">
          {editing ? (
            <button type="button" className="suggestion-reset-button" disabled={saving} onClick={restoreDefaults}>
              <RotateCcw aria-hidden="true" />
              <span>Reset</span>
            </button>
          ) : manage ? (
            <button type="button" className="suggestion-manage-button" disabled={running} aria-label="Edit suggestions" title="Edit suggestions" onClick={beginEditing}>
              <Pencil aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="suggestion-toggle-button"
            aria-controls="chat-suggestion-content"
            aria-expanded={expanded}
            aria-label={expanded ? "Fold suggestions" : "Show suggestions"}
            title={expanded ? "Fold suggestions" : "Show suggestions"}
            disabled={editing || saving}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
          </button>
        </div>
      </div> : null}

      {expanded && editing ? (
        <div className="suggestion-editor" aria-label="Edit chat suggestions">
          <div className="suggestion-editor-list">
            {drafts.map((suggestion, index) => (
              <div className="suggestion-edit-row" key={index}>
                <input
                  aria-label={`Suggestion ${index + 1}`}
                  value={suggestion}
                  maxLength={MAX_CHAT_SUGGESTION_CHARS}
                  disabled={saving}
                  onChange={(event) => updateSuggestion(index, event.target.value)}
                />
                <button type="button" disabled={saving} aria-label={`Delete suggestion ${index + 1}`} title="Delete suggestion" onClick={() => removeSuggestion(index)}>
                  <X aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>

          {drafts.length < MAX_CHAT_SUGGESTIONS ? (
            <div className="suggestion-add-row">
              <input
                aria-label="New suggestion"
                value={newSuggestion}
                maxLength={MAX_CHAT_SUGGESTION_CHARS}
                disabled={saving}
                placeholder="Add a suggestion"
                onChange={(event) => setNewSuggestion(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addSuggestion();
                  }
                }}
              />
              <button type="button" disabled={!canAdd || saving} aria-label="Add suggestion" title="Add suggestion" onClick={addSuggestion}>
                <Plus aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {error ? <p className="suggestion-error" role="alert">{error}</p> : null}

          <div className="suggestion-editor-actions">
            <button type="button" className="secondary-button" disabled={saving} onClick={cancelEditing}>Cancel</button>
            <button type="button" className="primary-button" disabled={saving} onClick={() => void saveSuggestions()}>Save</button>
          </div>
        </div>
      ) : expanded ? (
        <div className="chat-starters" id="chat-suggestion-content" aria-label="Chat starters">
          {suggestions.map((suggestion) => (
            <button key={suggestion} type="button" disabled={running} onClick={manage ? beginEditing : () => onSelect(suggestion)}>
              <span>{suggestion}</span>
            </button>
          ))}
          {manage && suggestions.length === 0 ? (
            <button type="button" className="empty-suggestion-button" disabled={running} onClick={beginEditing}>
              <Plus aria-hidden="true" />
              <span>Add a suggestion</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function hasSuggestion(suggestions: string[], candidate: string): boolean {
  const normalized = candidate.replace(/\s+/g, " ").trim().toLocaleLowerCase();
  return suggestions.some((suggestion) => suggestion.replace(/\s+/g, " ").trim().toLocaleLowerCase() === normalized);
}

function WelcomeMessage() {
  return (
    <div className="chat-row assistant-row welcome-row">
      <span className="chat-avatar" aria-hidden="true"><Bot /></span>
      <div className="chat-bubble assistant-bubble">
        <strong>What do you need done?</strong>
        <p>Ask about this page, or describe a task and watch it happen.</p>
      </div>
    </div>
  );
}

function ChatMessage({
  message,
  hideTime,
  copied,
  onCopy,
  rerunDisabled,
  onRerun,
}: {
  message: AgentChatMessage;
  hideTime: boolean;
  copied: boolean;
  onCopy: () => void;
  rerunDisabled: boolean;
  onRerun: (message: string) => Promise<void>;
}) {
  const isUser = message.role === "user";
  return (
    <div className={`chat-row ${isUser ? "user-row" : "assistant-row"}`}>
      {!isUser ? <span className="chat-avatar" aria-hidden="true"><Bot /></span> : null}
      <div className={`chat-message-stack ${message.kind === "question" ? "question-message" : ""}`}>
        {message.kind === "question" ? <span className="message-label">Needs your input</span> : null}
        {(message.attachments?.length || message.referencedTabs?.length) ? (
          <div className="message-meta-chips">
            {message.referencedTabs?.map((tab) => (
              <span key={tab.url} className="meta-chip" title={tab.url}>
                <AtSign aria-hidden="true" />
                {tab.title.slice(0, 28)}
              </span>
            ))}
            {message.attachments?.map((att) => (
              <span key={att.id} className="meta-chip">
                <ImageIcon aria-hidden="true" />
                {att.name.slice(0, 24)}
              </span>
            ))}
          </div>
        ) : null}
        <div className={`chat-bubble ${isUser ? "user-bubble" : "assistant-bubble"} ${message.streaming ? "is-streaming" : ""} ${message.kind === "error" ? "error-bubble" : ""}`}>
          {isUser ? (
            <p>{message.content}</p>
          ) : (
            <>
              <Markdown text={message.content || (message.streaming ? "…" : "")} />
              {message.streaming ? <span className="stream-cursor" aria-hidden="true" /> : null}
            </>
          )}
        </div>
        <div className="chat-message-footer">
          <time>{formatMessageTime(message.timestamp)}</time>
          {!isUser && !hideTime && message.responseTimeMs !== undefined ? (
            <span className="chat-response-time">{formatResponseTime(message.responseTimeMs)}</span>
          ) : null}
          {!isUser && message.kind === "answer" && !message.streaming ? (
            <button type="button" className="chat-copy-button" onClick={onCopy}>
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              {copied ? "Copied" : "Copy"}
            </button>
          ) : null}
          {isUser ? (
            <button
              type="button"
              className="chat-rerun-button"
              disabled={rerunDisabled}
              aria-label="Run again"
              title="Run again"
              onClick={() => void onRerun(message.content)}
            >
              <RotateCcw aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      {isUser ? <span className="chat-avatar user-avatar" aria-hidden="true"><User /></span> : null}
    </div>
  );
}

function formatMessageTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}

function formatResponseTime(responseTimeMs: number): string {
  const totalSeconds = Math.max(0.1, responseTimeMs / 1_000);
  if (totalSeconds < 10) {
    return `${totalSeconds.toFixed(1)}s`;
  }
  if (totalSeconds < 60) {
    return `${Math.round(totalSeconds)}s`;
  }

  const roundedSeconds = Math.round(totalSeconds);
  const minutes = Math.floor(roundedSeconds / 60);
  const seconds = roundedSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}
