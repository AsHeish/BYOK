import { useMemo, useState } from "react";
import { FileSpreadsheet, FileJson, Search, X } from "lucide-react";
import { extractDomain, runReportToCsv, runReportToJson } from "../../shared/exportData";
import type { ChatThread, RunReport, RunStatus } from "../../shared/types";
import { RUN_STATUS_LABELS, formatDuration, getRunSteps } from "../runText";
import { ConfirmButton } from "./ConfirmButton";
import { Markdown } from "./Markdown";

interface RunHistoryProps {
  threads?: ChatThread[];
  onOpenThread?: (id: string) => void;
  reports: RunReport[];
  running: boolean;
  onRerun: (task: string) => Promise<void>;
  onDelete: (runId: string) => Promise<void>;
  onClear: () => Promise<void>;
}

const STATUS_FILTERS: Array<{ label: string; statuses?: RunStatus[] }> = [
  { label: "All" },
  { label: "Finished", statuses: ["completed", "partial"] },
  { label: "Not finished", statuses: ["failed", "step_limit", "interrupted", "blocked"] },
  { label: "Stopped", statuses: ["stopped"] },
];

export function RunHistory({ threads = [], onOpenThread, reports, running, onRerun, onDelete, onClear }: RunHistoryProps) {
  const [copiedId, setCopiedId] = useState<string>();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState(STATUS_FILTERS[0]);
  const [domainFilter, setDomainFilter] = useState("all");

  const domains = useMemo(() => {
    const set = new Set<string>();
    for (const report of reports) {
      const domain = extractDomain(report.startUrl);
      if (domain) set.add(domain);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [reports]);

  const filteredReports = useMemo(() => {
    const q = query.trim().toLowerCase();
    return reports.filter((report) => {
      if (statusFilter.statuses && !statusFilter.statuses.includes(report.status)) {
        return false;
      }
      if (domainFilter !== "all" && extractDomain(report.startUrl) !== domainFilter) {
        return false;
      }
      if (!q) return true;
      return (
        report.task.toLowerCase().includes(q) ||
        report.startUrl.toLowerCase().includes(q) ||
        (report.startTitle || "").toLowerCase().includes(q) ||
        (report.finalReport || "").toLowerCase().includes(q)
      );
    });
  }, [reports, query, statusFilter, domainFilter]);

  const queryText = query.trim().toLowerCase();
  const matchingThreads = threads.filter(thread =>
    thread.title.toLowerCase().includes(queryText) ||
    thread.messages.some(message => message.content.toLowerCase().includes(queryText))
  );
  const threadForRun = new Map<string, ChatThread>();
  for (const thread of threads) {
    for (const message of thread.messages) {
      if (message.runId) threadForRun.set(message.runId, thread);
    }
  }

  const represented = new Set(filteredReports.map(report => threadForRun.get(report.id)?.id));
  const chats = !statusFilter.statuses && domainFilter === "all"
    ? matchingThreads.filter(thread => thread.messages.length && !represented.has(thread.id))
    : [];

  async function copyReport(report: RunReport) {
    await navigator.clipboard.writeText(formatRunReport(report));
    setCopiedId(report.id);
    window.setTimeout(() => setCopiedId((current) => current === report.id ? undefined : current), 1500);
  }

  function downloadFile(filename: string, content: string, mimeType: string) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function exportCsv(report: RunReport) {
    const slug = report.task
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "run-report";
    downloadFile(`${slug}.csv`, runReportToCsv(report), "text/csv;charset=utf-8");
  }

  function exportJson(report: RunReport) {
    const slug = report.task
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "run-report";
    downloadFile(`${slug}.json`, runReportToJson(report), "application/json");
  }

  return (
    <section className="history-panel" aria-label="Run history">
      {reports.length + threads.length > 0 ? (
        <div className="history-filters">
          <div className="history-search-box">
            <Search aria-hidden="true" />
            <input
              type="search"
              aria-label="Search run history"
              placeholder="Search past tasks"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="history-search-clear"
                aria-label="Clear search"
                onClick={() => setQuery("")}
              >
                <X aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <div className="history-filter-row">
            <div className="filter-pills" role="group" aria-label="Filter by status">
              {STATUS_FILTERS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  className={`filter-pill ${statusFilter === item ? "active" : ""}`}
                  aria-pressed={statusFilter === item}
                  onClick={() => setStatusFilter(item)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {domains.length > 1 ? (
              <select
                className="history-domain-select"
                aria-label="Filter by website"
                value={domainFilter}
                onChange={(event) => setDomainFilter(event.target.value)}
              >
                <option value="all">All websites</option>
                {domains.map((domain) => (
                  <option key={domain} value={domain}>
                    {domain}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
        </div>
      ) : null}

      {chats.map(thread => (
        <button key={thread.id} type="button" className="past-thread" disabled={running}
          onClick={() => onOpenThread?.(thread.id)}>
          {thread.title}<small>{new Date(thread.updatedAt).toLocaleDateString()}</small>
        </button>
      ))}
      {reports.length === 0 && !threads.some(thread => thread.messages.length) ? (
        <p className="empty-history">No saved tasks yet. Finished tasks appear here, so you can reopen or repeat them.</p>
      ) : filteredReports.length === 0 && !chats.length ? (
        <p className="empty-history">No tasks match your filters.</p>
      ) : null}

      <div className="run-report-list">
        {filteredReports.map((report) => {
          const thread = threadForRun.get(report.id);
          const progress = getRequirementProgress(report);
          const domain = extractDomain(report.startUrl);
          const steps = getRunSteps(report);
          const tableCount = (report.extractedData || []).reduce(
            (sum, d) => sum + d.tables.length,
            0,
          );
          return (
            <article className="run-report" key={report.id}>
              <header className="run-report-header">
                {thread ? (
                  <button type="button" className="past-thread" disabled={running} title="Open this chat"
                    onClick={() => onOpenThread?.(thread.id)}>{report.task}</button>
                ) : <strong>{report.task}</strong>}
                <div className="run-report-meta">
                  <span className={`run-status ${report.status}`}>{RUN_STATUS_LABELS[report.status]}</span>
                  {domain ? <span>{domain}</span> : null}
                  <time>{formatDate(report.startedAt)}</time>
                </div>
              </header>

              {report.finalReport ? (
                <div className="run-report-output">
                  <Markdown text={report.finalReport} />
                </div>
              ) : report.failureReason ? (
                <p className="run-report-error">{report.failureReason}</p>
              ) : null}

              {report.findings.length ? (
                <details className="run-findings">
                  <summary>What it found ({report.findings.length})</summary>
                  <ol>
                    {report.findings.map((finding) => (
                      <li key={finding.id}>
                        <strong>{finding.label}</strong>
                        <Markdown text={finding.text} />
                      </li>
                    ))}
                  </ol>
                </details>
              ) : null}

              <div className="button-row run-report-actions">
                <button type="button" className="secondary-button" disabled={running} onClick={() => void onRerun(report.task)}>
                  Run again
                </button>
                <button type="button" className="secondary-button" onClick={() => void copyReport(report)}>
                  {copiedId === report.id ? "Copied" : "Copy"}
                </button>
              </div>
              <details className="run-findings">
                <summary>Details</summary>
                <p>{[
                  report.endedAt ? `Took ${formatDuration(report.endedAt - report.startedAt)}` : "",
                  progress.total ? `${progress.satisfied} of ${progress.total} ${progress.total === 1 ? "goal" : "goals"} met` : "",
                  `${report.usage.totalTokens.toLocaleString()} tokens used`,
                ].filter(Boolean).join(" · ")}</p>
                {steps.length > 0 ? <ol>{steps.map((step, index) => <li key={index}>{step}</li>)}</ol> : null}
              <div className="button-row run-report-actions">
                <button
                  className="secondary-button button-with-icon"
                  title={tableCount > 0 ? "Export extracted tables as CSV" : "Export run report as CSV"}
                  onClick={() => exportCsv(report)}
                >
                  <FileSpreadsheet aria-hidden="true" />
                  Save as CSV
                </button>
                <button
                  className="secondary-button button-with-icon"
                  title="Export full run report as JSON"
                  onClick={() => exportJson(report)}
                >
                  <FileJson aria-hidden="true" />
                  Save as JSON
                </button>
                <ConfirmButton className="danger-button subtle-danger" disabled={running}
                  confirmLabel="Click again to delete" onConfirm={() => void onDelete(report.id)}>
                  Delete
                </ConfirmButton>
              </div>
              </details>
            </article>
          );
        })}
      </div>

      {reports.length > 0 ? (
        <div className="history-toolbar">
          <p>Saved only in this browser.</p>
          <ConfirmButton className="text-button" disabled={running}
            confirmLabel="Click again to delete all reports" onConfirm={() => void onClear()}>
            Delete all reports
          </ConfirmButton>
        </div>
      ) : null}
    </section>
  );
}

function getRequirementProgress(report: RunReport): { satisfied: number; total: number } {
  let satisfied = 0;
  let total = 0;
  for (const requirement of report.requirements) {
    const statuses = requirement.items?.length
      ? requirement.items.map((item) => item.status)
      : [requirement.status];
    total += statuses.length;
    satisfied += statuses.filter((status) => status === "satisfied").length;
  }
  return { satisfied, total };
}

function formatRunReport(report: RunReport): string {
  const progress = getRequirementProgress(report);
  const findings = report.findings.length
    ? ["", "## Findings", ...report.findings.map((finding) => `### ${finding.label}\n${finding.text}`)]
    : [];
  return [
    `# ${report.task}`,
    `Status: ${RUN_STATUS_LABELS[report.status]}`,
    `Requirements: ${progress.satisfied}/${progress.total} satisfied`,
    report.finalReport ? `\n${report.finalReport}` : "",
    report.failureReason ? `\nReason: ${report.failureReason}` : "",
    ...findings,
  ].filter(Boolean).join("\n");
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(timestamp);
}
