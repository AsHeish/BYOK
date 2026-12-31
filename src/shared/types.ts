import type { AgentKey } from "./keys";

export type Provider =
  | "openai"
  | "anthropic"
  | "gemini"
  | "groq"
  | "ollama"
  | "lmstudio"
  | "custom";
export type OpenAiApi = "responses" | "chat";
export type PromptCacheMode = "auto" | "on" | "off";

export interface JevSettings {
  mode: "off" | "shadow" | "fast";
  apiKey: string;
}

export interface JevUsageSnapshot {
  requests: number;
  helperRequests?: number;
  lastDecision?: Array<{
    question: string;
    choice: string;
    confidence: number;
    probabilities: Array<{ option: string; probability: number }>;
  }>;
  fastDecisions: number;
  shadowDecisions: number;
  fallbacks: number;
  inputTokens: number;
  outputTokens: number;
  totalLatencyMs: number;
  estimatedCostUsd: number;
}

export interface AgentSettings {
  provider: Provider;
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  synthesisModel?: string;
  maxSteps: number;
  observationTokenLimit?: number;
  maxActionsPerResponse?: number;
  maxParallelTabs?: number;
  requestTimeoutSeconds: number;
  promptCacheMode: PromptCacheMode;
  disableThinking?: boolean;
  inputTokenCostPerMillion?: number;
  cachedInputTokenCostPerMillion?: number;
  outputTokenCostPerMillion?: number;
  // Never waits for the user: no form approval, and questions go back to the model.
  autonomous?: boolean;
  askBeforeSending?: boolean;
  highlightActions?: boolean;
  // Sends real mouse and keyboard input through the browser's debugger connection.
  trustedInput?: boolean;
  saveRunHistory: boolean;
  theme: "light" | "dark";
  jev?: JevSettings;
}

export interface AiConfigurationProfile {
  id: string;
  name: string;
  provider: Provider;
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  synthesisModel?: string;
  maxSteps: number;
  observationTokenLimit?: number;
  maxActionsPerResponse?: number;
  maxParallelTabs?: number;
  requestTimeoutSeconds: number;
  promptCacheMode: PromptCacheMode;
  disableThinking?: boolean;
  inputTokenCostPerMillion?: number;
  cachedInputTokenCostPerMillion?: number;
  outputTokenCostPerMillion?: number;
  createdAt: number;
  updatedAt: number;
}

export type RiskLevel = "low" | "medium" | "high";

export type AgentActionType =
  | "click"
  | "multi_click"
  | "drag"
  | "multi_drag"
  | "upload_file"
  | "fill"
  | "type"
  | "select"
  | "press_key"
  | "hover"
  | "click_at"
  | "find_in_page"
  | "summarize_page"
  | "read_page"
  | "inspect_screenshot"
  | "summarize_pdf"
  | "list_downloads"
  | "scroll"
  | "navigate"
  | "go_back"
  | "go_forward"
  | "reload"
  | "open_tab"
  | "switch_tab"
  | "close_tab"
  | "run_parallel"
  | "wait_for"
  | "extract"
  | "ask_user"
  | "done";

export interface ParallelWorkerSpec {
  url: string;
  goal: string;
  label?: string;
  maxSteps?: number;
  closeOnFinish?: boolean;
}

export type ParallelWorkerState =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export interface ParallelWorkerStatus {
  id: string;
  tabAlias?: string;
  tabId?: number;
  label: string;
  url: string;
  status: ParallelWorkerState;
  step: number;
  maxSteps: number;
  lastMessage?: string;
  error?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface AgentDragPair {
  elementId: string;
  targetElementId: string;
}

export interface AgentActionGuard {
  id: string;
  documentId: string;
  formState?: string;
  url: string;
  targets: Record<string, string>;
}

// What the content script asks the background to send as real browser input.
export type TrustedInput =
  | { kind: "click" | "hover"; x: number; y: number }
  | { kind: "key"; key: AgentKey }
  | { kind: "text"; text: string };

// What an action in a cross-origin frame is checked against.
export type FrameGuardState = Pick<
  AgentActionGuard,
  "documentId" | "formState" | "url"
>;

export interface AgentAction {
  suggestions?: string[];
  type: AgentActionType;
  guard?: AgentActionGuard;
  elementId?: string;
  elementIds?: string[];
  targetElementId?: string;
  dragPairs?: AgentDragPair[];
  fileId?: string;
  downloadId?: number;
  maxItems?: number;
  text?: string;
  matchNumber?: number;
  key?: AgentKey;
  // For fill and type: overwrite the current value instead of preserving it.
  replace?: boolean;
  // For click and multi_click on a checkbox or switch: the wanted state.
  checked?: boolean;
  // For click_at: a position in the latest screenshot, from 0 to 1000 on each axis.
  x?: number;
  y?: number;
  url?: string;
  tabAlias?: string;
  parallelTasks?: ParallelWorkerSpec[];
  direction?: "up" | "down" | "left" | "right";
  outcome?: "completed" | "partial";
  waitCondition?: WaitCondition;
  timeoutMs?: number;
}

export type WaitCondition =
  | "document_ready"
  | "dom_stable"
  | "url_changed"
  | "text_present"
  | "text_absent"
  | "element_hidden"
  | "element_enabled";

export interface AgentRequirementItemProposal {
  label: string;
}

export interface AgentRequirementProposal {
  text: string;
  expectedItemCount?: number;
  items?: AgentRequirementItemProposal[];
}

export interface AgentRequirementItemUpdate {
  itemId: string;
  status: RequirementStatus;
  evidenceIds?: string[];
  blockedReason?: string;
}

export interface AgentRequirementUpdate {
  requirementId: string;
  status?: RequirementStatus;
  evidenceIds?: string[];
  blockedReason?: string;
  expectedItemCount?: number;
  addItems?: AgentRequirementItemProposal[];
  itemUpdates?: AgentRequirementItemUpdate[];
}

export interface AgentModelResponse {
  mode: "chat" | "browser";
  thought_summary: string;
  risk_level: RiskLevel;
  navigationGoal?: string;
  action?: AgentAction;
  actions?: AgentAction[];
  requirements?: AgentRequirementProposal[];
  requirementUpdates?: AgentRequirementUpdate[];
}

export interface ModelUsageEvent {
  provider: Provider;
  model: string;
  promptTokens?: number;
  cachedPromptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  elapsedMs: number;
  attempts: number;
  status: number | "timeout";
  ok: boolean;
  timestamp: number;
}

export interface AgentUsageSnapshot {
  jev?: JevUsageSnapshot;
  requestCount: number;
  successfulRequestCount: number;
  cacheHitRequestCount: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  totalTokens: number;
  totalLatencyMs: number;
  averageLatencyMs?: number;
  lastLatencyMs?: number;
  lastStatus?: number | "timeout";
  estimatedCostUsd?: number;
  costConfigured: boolean;
  provider?: Provider;
  model?: string;
  updatedAt?: number;
}

export type RunStatus =
  | "running"
  | "completed"
  | "partial"
  | "blocked"
  | "stopped"
  | "failed"
  | "step_limit"
  | "interrupted";

export type RequirementStatus = "pending" | "satisfied" | "blocked";

export interface RunRequirementItem {
  id: string;
  label: string;
  status: RequirementStatus;
  evidenceIds: string[];
  blockedReason?: string;
}

export interface RunRequirement {
  id: string;
  text: string;
  status: RequirementStatus;
  evidenceIds: string[];
  blockedReason?: string;
  expectedItemCount?: number;
  items?: RunRequirementItem[];
  createdAt: number;
  updatedAt: number;
}

export interface RunEvidence {
  id: string;
  kind: "observation" | "action" | "finding" | "download" | "user";
  summary: string;
  // What the agent did in plain words, for people. The summary is written for the model.
  step?: string;
  tabAlias?: string;
  url?: string;
  createdAt: number;
}

export interface RunFinding {
  id: string;
  tabAlias: string;
  label: string;
  url?: string;
  text: string;
  createdAt: number;
}

export interface RunReport {
  id: string;
  task: string;
  status: RunStatus;
  startUrl: string;
  startTitle?: string;
  requirements: RunRequirement[];
  evidence: RunEvidence[];
  findings: RunFinding[];
  extractedData?: ExtractedPageData[];
  finalReport?: string;
  failureReason?: string;
  usage: AgentUsageSnapshot;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
}

export interface DomElementInfo {
  id: string;
  fingerprint?: string;
  tag: string;
  frameContext?: string;
  rootContext?: string;
  role?: string;
  type?: string;
  text?: string;
  label?: string;
  name?: string;
  placeholder?: string;
  accept?: string;
  context?: string;
  // Text of the row or card around a control whose name is repeated on the page.
  nearbyText?: string;
  questionNumber?: string;
  value?: string;
  checkedState?: "checked" | "unchecked" | "mixed";
  href?: string;
  options?: string[];
  isDraggable?: boolean;
  isDropTarget?: boolean;
  isFocused?: boolean;
  isExpanded?: boolean;
  isSelected?: boolean;
  isReadOnly?: boolean;
  isDisabled: boolean;
  isSensitive: boolean;
}

export interface PageObservation {
  frameGuards?: Record<number, FrameGuardState>;
  documentId?: string;
  formState?: string;
  isLoading?: boolean;
  url: string;
  title: string;
  text: string;
  elements: DomElementInfo[];
  interactiveElementCount?: number;
  viewport?: PageViewportInfo;
  frames?: PageFrameInfo[];
}

export interface PageViewportInfo {
  scrollContainerId?: string;
  scrollContainerLabel?: string;
  scrollX: number;
  scrollY: number;
  viewportWidth: number;
  viewportHeight: number;
  pageWidth: number;
  pageHeight: number;
  progressPercent: number;
}

export interface PageFrameInfo {
  id: string;
  title?: string;
  url?: string;
  accessible: boolean;
  reason?: string;
}

export interface FullPageDocument {
  url: string;
  title: string;
  byline?: string;
  excerpt?: string;
  markdown: string;
  sourceCharacters: number;
  truncated: boolean;
}

export interface ContentWaitCheckRequest {
  condition: WaitCondition;
  text?: string;
  elementId?: string;
  baselineUrl?: string;
  settlingAfter?: SettlingAfter;
}

export type SettlingAfter = "interaction" | "navigation";

// "responded": the page visibly reacted to the last action.
// "new-view": another document or URL is showing real content.
export type SettlementEvidence = "responded" | "new-view";

export interface PageSettlementSignals {
  evidence?: SettlementEvidence;
  completedRequests: number;
}

export interface ContentWaitCheckResult {
  matched: boolean;
  signature: string;
  url: string;
  readyState: DocumentReadyState;
  settlement?: PageSettlementSignals;
}

export interface StagedUploadFile {
  id: string;
  name: string;
  type: string;
  size: number;
  dataUrl: string;
  createdAt: number;
}

export interface ContentActionResult {
  // The link, button or other clickable element that holds the text found by find_in_page.
  matchedElementId?: string;
  trustedInput?: TrustedInput;
  ok: boolean;
  message: string;
  recoverable?: boolean;
  notExecuted?: boolean;
  observation?: PageObservation;
  data?: unknown;
}

export interface ExtractedPageData {
  url: string;
  title: string;
  headings: string[];
  links: Array<{ text: string; href: string }>;
  tables: Array<{ caption?: string; headers: string[]; rows: string[][] }>;
  forms: Array<{ labels: string[]; controls: DomElementInfo[] }>;
  text: string;
}

export interface AgentLogEntry {
  // Set only for the steps of a run, which the chat lists while the agent works.
  runId?: string;
  target?: { tabId: number; elementId: string; fingerprint: string };
  id: string;
  level: "info" | "success" | "warning" | "error";
  message: string;
  // Plain text, e.g. raw model output; never parsed as markdown.
  details?: string;
  timestamp: number;
}

export interface ModelRetryStatus {
  title?: string;
  message: string;
  attempt: number;
  maxAttempts: number;
}

export interface OpenTabInfo {
  tabId: number;
  windowId?: number;
  title: string;
  url: string;
  active: boolean;
  favIconUrl?: string;
}

export interface PageSelectionInfo {
  text: string;
  url: string;
  title: string;
}

export interface ChatThread {
  id: string;
  title: string;
  messages: AgentChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface AgentChatAttachment {
  id: string;
  name: string;
  type: string;
  dataUrl: string;
}

export interface AgentChatMessage {
  suggestions?: string[];
  id: string;
  role: "user" | "assistant";
  content: string;
  kind: "message" | "answer" | "question" | "error";
  timestamp: number;
  runId?: string;
  responseTimeMs?: number;
  streaming?: boolean;
  attachments?: Array<{ id: string; name: string; type: string }>;
  referencedTabs?: Array<{ title: string; url: string }>;
}

export interface SafetyDecision {
  allowed: boolean;
  recoverable?: boolean;
  riskLevel: RiskLevel;
  reason: string;
}

export interface ChatSendOptions {
  retryRunId?: string;
  tabIds?: number[];
  selection?: PageSelectionInfo;
  images?: AgentChatAttachment[];
  threadId?: string;
}

// Names the browser window whose side panel sends or receives the message.
export type WindowScoped<T> = T & { windowId?: number };

export type SidePanelToBackgroundMessage =
  | {
      type: "SIDEPANEL_SEND_CHAT";
      message: string;
      settings: AgentSettings;
      options?: ChatSendOptions;
    }
  | {
      type: "SIDEPANEL_RUN_TASK";
      task: string;
      settings: AgentSettings;
      options?: ChatSendOptions;
    }
  | {
      type: "SIDEPANEL_TEST_MODEL_CONNECTION";
      settings: AgentSettings;
      target?: "jev";
    }
  | { type: "SIDEPANEL_STOP_TASK" }
  | { type: "SIDEPANEL_STOP_WORKER"; workerId: string }
  | { type: "SIDEPANEL_FOCUS_TAB"; tabId: number }
  | { type: "SIDEPANEL_LIST_OPEN_TABS" }
  | { type: "SIDEPANEL_GET_PAGE_SELECTION" }
  | { type: "SIDEPANEL_CLEAR_CHAT"; threadId?: string }
  | { type: "SIDEPANEL_SELECT_THREAD"; threadId: string }
  | { type: "SIDEPANEL_CREATE_THREAD"; title?: string }
  | { type: "SIDEPANEL_RENAME_THREAD"; threadId: string; title: string }
  | { type: "SIDEPANEL_DELETE_THREAD"; threadId: string }
  | { type: "SIDEPANEL_CONSUME_CONTEXT_PROMPT" }
  | { type: "SIDEPANEL_GET_STATE" };

export type BackgroundToSidePanelMessage =
  | { type: "AGENT_LOG"; entry: AgentLogEntry }
  | { type: "AGENT_CHAT_MESSAGE"; message: AgentChatMessage; threadId?: string }
  | {
      type: "AGENT_CHAT_STREAM_DELTA";
      messageId: string;
      delta: string;
      done?: boolean;
      threadId?: string;
    }
  | { type: "AGENT_CHAT_CLEARED"; threadId?: string }
  | {
      type: "AGENT_THREADS_UPDATED";
      threads: ChatThread[];
      activeThreadId: string;
    }
  | {
      type: "AGENT_CONTEXT_PROMPT";
      prompt: string;
      selection?: PageSelectionInfo;
      autoSend?: boolean;
    }
  | { type: "AGENT_STATUS"; running: boolean; taskId?: string }
  | { type: "AGENT_MODEL_STATUS"; waiting: boolean }
  | { type: "AGENT_MODEL_RETRY_STATUS"; status: ModelRetryStatus | null }
  | { type: "AGENT_WORKERS_UPDATE"; workers: ParallelWorkerStatus[] }
  | { type: "USAGE_UPDATE"; usage: AgentUsageSnapshot };

export type BackgroundToContentMessage =
  | { type: "CONTENT_HIGHLIGHT"; elementId: string; fingerprint: string }
  | { type: "CONTENT_OBSERVE"; observationTokenLimit?: number }
  | {
      type: "CONTENT_EXECUTE";
      trusted?: boolean;
      highlight?: boolean;
      askBeforeSending?: boolean;
      action: AgentAction;
      trackResponse?: boolean;
    }
  | { type: "CONTENT_READ_PAGE" }
  | { type: "CONTENT_GET_SELECTION" }
  | { type: "CONTENT_CHECK_WAIT"; request: ContentWaitCheckRequest };

export type ContentToBackgroundResponse =
  | PageObservation
  | ContentActionResult
  | FullPageDocument
  | PageSelectionInfo
  | ContentWaitCheckResult;
