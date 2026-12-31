import { createId } from "../shared/ids";
import {
  clampMaxParallelTabs,
  DEFAULT_SETTINGS,
  DEFAULT_WORKER_MAX_STEPS,
  MAX_WORKER_MAX_STEPS,
  normalizePositiveInteger,
} from "../shared/defaults";
import type {
  AgentAction,
  AgentActionType,
  AgentModelResponse,
  AgentSettings,
  DomElementInfo,
  FullPageDocument,
  PageObservation,
  ParallelWorkerSpec,
  ParallelWorkerStatus,
} from "../shared/types";
import { buildWorkerMessages } from "./prompts";
import { guardObservedAction, validateAgentAction } from "./safety";
import type { ChatMessage } from "./modelClient";
import { ModelClientError, ModelRequestCancelledError } from "./modelClient";

const ALLOWED_WORKER_ACTION_TYPES = new Set<AgentActionType>([
  "click",
  "multi_click",
  "drag",
  "multi_drag",
  "fill",
  "type",
  "select",
  "press_key",
  "hover",
  "summarize_page",
  "read_page",
  "scroll",
  "find_in_page",
  "navigate",
  "go_back",
  "go_forward",
  "reload",
  "wait_for",
  "extract",
  "done",
]);

const GUARDED_WORKER_ACTION_TYPES = new Set<AgentActionType>([
  "click",
  "multi_click",
  "drag",
  "multi_drag",
  "fill",
  "type",
  "select",
  "press_key",
  "hover",
  "scroll",
  "navigate",
]);

const BATCH_HALT_ACTION_TYPES = new Set<AgentActionType>([
  "navigate",
  "go_back",
  "go_forward",
  "reload",
  "wait_for",
  "read_page",
  "find_in_page",
]);

export interface ParallelWorkerTabHandle {
  tabId: number;
  tabAlias: string;
}

export interface ParallelWorkerOutcome {
  id: string;
  label: string;
  url: string;
  tabAlias?: string;
  status: "completed" | "failed" | "stopped";
  summary: string;
}

export interface ParallelWorkersHost {
  parentTask: string;
  settings: AgentSettings;
  parentSignal: AbortSignal;
  openWorkerTab: (
    url: string,
  ) => Promise<
    { ok: true; tab: ParallelWorkerTabHandle } | { ok: false; message: string }
  >;
  closeWorkerTab: (tabId: number) => Promise<void>;
  isWorkerTabOwned: (tabId: number) => Promise<boolean>;
  observeTab: (tabId: number) => Promise<PageObservation>;
  readTabDocument: (tabId: number) => Promise<FullPageDocument>;
  executeTabAction: (
    tabId: number,
    tabAlias: string,
    action: AgentAction,
    signal: AbortSignal,
  ) => Promise<{
    ok: boolean;
    message: string;
    recoverable?: boolean;
    observation?: PageObservation;
  }>;
  requestModel: (
    messages: ChatMessage[],
    signal: AbortSignal,
  ) => Promise<AgentModelResponse>;
  recordFinding: (args: {
    tabAlias: string;
    label: string;
    url?: string;
    text: string;
  }) => void;
  recordActionEvidence: (args: {
    tabAlias: string;
    url?: string;
    action: AgentAction;
    message: string;
    target?: DomElementInfo;
  }) => void;
  recordObservationEvidence: (args: {
    tabAlias: string;
    observation: PageObservation;
  }) => void;
  onLog: (
    level: "info" | "success" | "warning" | "error",
    message: string,
  ) => void;
  onWorkersChange: (workers: ParallelWorkerStatus[]) => void;
  sleep: (ms: number) => Promise<void>;
}

export interface ParallelWorkerBatchController {
  promise: Promise<ParallelWorkerOutcome[]>;
  stopWorker: (workerId: string, reason?: string) => boolean;
  stopWorkerByTabId: (tabId: number, reason?: string) => boolean;
  getStatuses: () => ParallelWorkerStatus[];
}

export function startParallelWorkerBatch(
  specs: ParallelWorkerSpec[],
  host: ParallelWorkersHost,
): ParallelWorkerBatchController {
  const maxConcurrency = clampMaxParallelTabs(host.settings.maxParallelTabs);
  const statuses: ParallelWorkerStatus[] = specs.map((spec, index) => ({
    id: createId("worker"),
    label: (
      spec.label ||
      formatUrlLabel(spec.url) ||
      `Worker ${index + 1}`
    ).slice(0, 48),
    url: spec.url,
    status: "queued",
    step: 0,
    maxSteps: clampWorkerMaxSteps(spec.maxSteps),
  }));

  const workerControllers = new Map<string, AbortController>();
  const workerStopReasons = new Map<string, string>();
  const tabToWorkerId = new Map<number, string>();
  const outcomes: ParallelWorkerOutcome[] = new Array(specs.length);

  const emit = () => {
    host.onWorkersChange(statuses.map((entry) => ({ ...entry })));
  };

  const stopWorker = (
    workerId: string,
    reason = "Stopped by user.",
  ): boolean => {
    const status = statuses.find((entry) => entry.id === workerId);
    if (
      !status ||
      status.status === "completed" ||
      status.status === "failed" ||
      status.status === "stopped"
    ) {
      return false;
    }
    workerStopReasons.set(workerId, reason);
    const controller = workerControllers.get(workerId);
    if (controller) {
      controller.abort();
    } else if (status.status === "queued") {
      status.status = "stopped";
      status.lastMessage = reason;
      status.endedAt = Date.now();
      emit();
    }
    return true;
  };

  const stopWorkerByTabId = (
    tabId: number,
    reason = "Worker tab was closed or left the agent tab group.",
  ): boolean => {
    const workerId = tabToWorkerId.get(tabId);
    if (!workerId) {
      return false;
    }
    return stopWorker(workerId, reason);
  };

  const onParentAbort = () => {
    for (const status of statuses) {
      stopWorker(status.id, "Stopped by user.");
    }
  };
  host.parentSignal.addEventListener("abort", onParentAbort, { once: true });

  emit();

  let nextIndex = 0;
  const runNext = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= specs.length) {
        return;
      }

      const spec = specs[index];
      const status = statuses[index];
      if (status.status === "stopped" || host.parentSignal.aborted) {
        status.status = "stopped";
        status.lastMessage =
          workerStopReasons.get(status.id) || "Stopped by user.";
        status.endedAt = Date.now();
        outcomes[index] = {
          id: status.id,
          label: status.label,
          url: status.url,
          tabAlias: status.tabAlias,
          status: "stopped",
          summary: status.lastMessage,
        };
        emit();
        continue;
      }

      const controller = new AbortController();
      workerControllers.set(status.id, controller);
      if (host.parentSignal.aborted) {
        controller.abort();
      }

      outcomes[index] = await runSingleWorker(
        spec,
        status,
        controller.signal,
        workerStopReasons,
        tabToWorkerId,
        host,
        emit,
      );
      workerControllers.delete(status.id);
    }
  };

  const poolSize = Math.min(maxConcurrency, specs.length);
  const promise = Promise.all(Array.from({ length: poolSize }, () => runNext()))
    .then(() => outcomes)
    .finally(() => {
      host.parentSignal.removeEventListener("abort", onParentAbort);
      emit();
    });

  return {
    promise,
    stopWorker,
    stopWorkerByTabId,
    getStatuses: () => statuses.map((entry) => ({ ...entry })),
  };
}

async function runSingleWorker(
  spec: ParallelWorkerSpec,
  status: ParallelWorkerStatus,
  signal: AbortSignal,
  stopReasons: Map<string, string>,
  tabToWorkerId: Map<number, string>,
  host: ParallelWorkersHost,
  emit: () => void,
): Promise<ParallelWorkerOutcome> {
  status.status = "running";
  status.startedAt = Date.now();
  status.lastMessage = "Opening tab in AI Agent group...";
  emit();

  let tab: ParallelWorkerTabHandle | undefined;
  try {
    const opened = await host.openWorkerTab(spec.url);
    if (!opened.ok) {
      status.status = "failed";
      status.error = opened.message;
      status.lastMessage = opened.message;
      status.endedAt = Date.now();
      emit();
      return {
        id: status.id,
        label: status.label,
        url: spec.url,
        status: "failed",
        summary: opened.message,
      };
    }

    tab = opened.tab;
    status.tabId = tab.tabId;
    status.tabAlias = tab.tabAlias;
    tabToWorkerId.set(tab.tabId, status.id);
    status.lastMessage = `Opened ${tab.tabAlias}.`;
    emit();
    host.onLog(
      "info",
      `[${tab.tabAlias}] Parallel worker started: ${status.label}`,
    );

    let previousResult: string | undefined;
    let pendingDocument: FullPageDocument | undefined;
    const maxActions = normalizePositiveInteger(
      host.settings.maxActionsPerResponse,
      DEFAULT_SETTINGS.maxActionsPerResponse!,
    );

    for (let step = 1; step <= status.maxSteps; step += 1) {
      if (signal.aborted) {
        return finalizeStoppedWorker(status, stopReasons.get(status.id), emit);
      }

      if (!(await host.isWorkerTabOwned(tab.tabId))) {
        return finalizeStoppedWorker(
          status,
          `${tab.tabAlias} was closed or left the AI Agent tab group.`,
          emit,
        );
      }

      status.step = step;
      status.lastMessage = `Observing ${tab.tabAlias}...`;
      emit();

      const observation = await host.observeTab(tab.tabId);
      if (signal.aborted) {
        return finalizeStoppedWorker(status, stopReasons.get(status.id), emit);
      }
      status.url = observation.url || status.url;
      host.recordObservationEvidence({ tabAlias: tab.tabAlias, observation });

      const messages = buildWorkerMessages({
        parentTask: host.parentTask,
        goal: spec.goal,
        label: status.label,
        tabAlias: tab.tabAlias,
        observation,
        step,
        maxSteps: status.maxSteps,
        previousResult,
        document: pendingDocument,
        maxActionsPerResponse: maxActions,
        observationTokenLimit: host.settings.observationTokenLimit,
      });

      status.lastMessage = "Planning next step...";
      emit();

      let modelResponse: AgentModelResponse;
      try {
        modelResponse = await host.requestModel(messages, signal);
        pendingDocument = undefined;
      } catch (error) {
        if (signal.aborted || error instanceof ModelRequestCancelledError) {
          return finalizeStoppedWorker(
            status,
            stopReasons.get(status.id),
            emit,
          );
        }
        if (
          error instanceof ModelClientError &&
          /JSON|schema/i.test(error.message)
        ) {
          previousResult = `Invalid model JSON: ${error.message}. Return valid strict JSON.`;
          await host.sleep(300);
          continue;
        }
        throw error;
      }

      if (signal.aborted) {
        return finalizeStoppedWorker(status, stopReasons.get(status.id), emit);
      }

      const actions = getWorkerActions(modelResponse, maxActions);
      const disallowed = actions.find(
        (action) => !ALLOWED_WORKER_ACTION_TYPES.has(action.type),
      );
      if (disallowed) {
        previousResult = `Action "${disallowed.type}" is not allowed inside a parallel worker. Operate only on ${tab.tabAlias} and finish with done.`;
        continue;
      }

      if (
        actions.some((action) => action.type === "done") &&
        actions.length !== 1
      ) {
        previousResult = "done must be the only action in its batch.";
        continue;
      }

      const safety = validateAgentAction({
        modelResponse: { ...modelResponse, actions },
        task: spec.goal,
        observation,
      });
      if (!safety.allowed) {
        previousResult = safety.reason;
        if (!safety.recoverable) {
          status.status = "failed";
          status.error = safety.reason;
          status.lastMessage = safety.reason;
          status.endedAt = Date.now();
          emit();
          return {
            id: status.id,
            label: status.label,
            url: status.url,
            tabAlias: tab.tabAlias,
            status: "failed",
            summary: safety.reason,
          };
        }
        continue;
      }

      if (actions[0].type === "done") {
        const summary =
          actions[0].text?.trim() ||
          modelResponse.thought_summary ||
          `Completed ${status.label}.`;
        host.recordFinding({
          tabAlias: tab.tabAlias,
          label: `${status.label} (${observation.title || status.url})`,
          url: observation.url || status.url,
          text: summary,
        });
        status.status = "completed";
        status.lastMessage = summary.slice(0, 140);
        status.endedAt = Date.now();
        emit();
        host.onLog(
          "success",
          `[${tab.tabAlias}] Parallel worker completed: ${status.label}`,
        );
        return {
          id: status.id,
          label: status.label,
          url: observation.url || status.url,
          tabAlias: tab.tabAlias,
          status: "completed",
          summary,
        };
      }

      const batchMessages: string[] = [];
      let lastObservation = observation;
      for (const rawAction of actions) {
        if (signal.aborted) {
          return finalizeStoppedWorker(
            status,
            stopReasons.get(status.id),
            emit,
          );
        }
        if (!(await host.isWorkerTabOwned(tab.tabId))) {
          return finalizeStoppedWorker(
            status,
            `${tab.tabAlias} was closed or left the AI Agent tab group.`,
            emit,
          );
        }

        let action = rawAction;
        if (GUARDED_WORKER_ACTION_TYPES.has(action.type)) {
          const guarded = guardObservedAction(action, lastObservation);
          if (!guarded) {
            batchMessages.push("Action target became stale; re-observing.");
            break;
          }
          action = guarded;
        }

        status.lastMessage = `Executing ${action.type}...`;
        emit();

        if (action.type === "read_page") {
          pendingDocument = await host.readTabDocument(tab.tabId);
          batchMessages.push(
            `Read full page document for ${pendingDocument.title || pendingDocument.url}.`,
          );
          break;
        }

        const target = lastObservation.elements.find(
          (element) => element.id === action.elementId,
        );
        const result = await host.executeTabAction(
          tab.tabId,
          tab.tabAlias,
          action,
          signal,
        );
        batchMessages.push(result.message);
        if (result.observation) {
          lastObservation = result.observation;
        }
        if (result.ok) {
          host.recordActionEvidence({
            tabAlias: tab.tabAlias,
            url: lastObservation.url || status.url,
            action,
            message: result.message,
            target,
          });
        }
        if (!result.ok || BATCH_HALT_ACTION_TYPES.has(action.type)) {
          break;
        }
        await host.sleep(150);
      }

      previousResult = batchMessages.join(" ");
      await host.sleep(250);
    }

    const limitMessage = `Worker reached step limit (${status.maxSteps}) before finishing ${status.label}.`;
    host.recordFinding({
      tabAlias: tab.tabAlias,
      label: `${status.label} (partial)`,
      url: status.url,
      text: `${limitMessage}${previousResult ? ` Last result: ${previousResult}` : ""}`,
    });
    status.status = "failed";
    status.error = limitMessage;
    status.lastMessage = limitMessage;
    status.endedAt = Date.now();
    emit();
    return {
      id: status.id,
      label: status.label,
      url: status.url,
      tabAlias: tab.tabAlias,
      status: "failed",
      summary: limitMessage,
    };
  } catch (error) {
    if (signal.aborted || error instanceof ModelRequestCancelledError) {
      return finalizeStoppedWorker(status, stopReasons.get(status.id), emit);
    }
    const message = error instanceof Error ? error.message : String(error);
    status.status = "failed";
    status.error = message;
    status.lastMessage = message;
    status.endedAt = Date.now();
    emit();
    host.onLog(
      "error",
      `[${tab?.tabAlias || status.label}] Parallel worker failed: ${message}`,
    );
    return {
      id: status.id,
      label: status.label,
      url: status.url,
      tabAlias: tab?.tabAlias,
      status: "failed",
      summary: message,
    };
  } finally {
    if (tab) {
      tabToWorkerId.delete(tab.tabId);
      if (spec.closeOnFinish !== false) {
        await host.closeWorkerTab(tab.tabId).catch(() => undefined);
      }
    }
  }
}

function finalizeStoppedWorker(
  status: ParallelWorkerStatus,
  reason: string | undefined,
  emit: () => void,
): ParallelWorkerOutcome {
  const message = reason || "Stopped by user.";
  status.status = "stopped";
  status.lastMessage = message;
  status.endedAt = Date.now();
  emit();
  return {
    id: status.id,
    label: status.label,
    url: status.url,
    tabAlias: status.tabAlias,
    status: "stopped",
    summary: message,
  };
}

function getWorkerActions(
  response: AgentModelResponse,
  maxActions: number,
): AgentAction[] {
  const actions = response.actions?.length
    ? response.actions
    : response.action
      ? [response.action]
      : [{ type: "done" as const, text: response.thought_summary || "Done." }];
  return actions.slice(0, maxActions);
}

function clampWorkerMaxSteps(value?: number): number {
  const normalized = normalizePositiveInteger(value, DEFAULT_WORKER_MAX_STEPS);
  return Math.min(Math.max(normalized, 1), MAX_WORKER_MAX_STEPS);
}

function formatUrlLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return url.slice(0, 32);
  }
}
