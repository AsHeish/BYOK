import { useMemo, useState } from "react";
import { FileSpreadsheet, FileJson, Search, X } from "lucide-react";
import { extractDomain, runReportToCsv, runReportToJson } from "../../shared/exportData";
import type { RunReport, RunStatus } from "../../shared/types";
import { Markdown } from "./Markdown";

interface RunHistoryProps {
  reports: RunReport[];
  running: boolean;
  onRerun: (task: string) => Promise<void>;
  onDelete: (runId: string) => Promise<void>;
  onClear: () => Promise<void>;
}

const STATUS_FILTERS: Array<{ value: "all" | RunStatus; label: string }> = [
  { value: "all", label: "All" },
  { value: "completed", label: "Completed" },
  { value: "partial", label: "Partial" },
  { value: "failed", label: "Failed" },
  { value: "stopped", label: "Stopped" },
];

export function RunHistory({ reports, running, onRerun, onDelete, onClear }: RunHistoryProps) {
  const [copiedId, setCopiedId] = useState<string>();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | RunStatus>("all");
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
      if (statusFilter !== "all" && report.status !== statusFilter) {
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

  const hasFilters = Boolean(query.trim()) || statusFilter !== "all" || domainFilter !== "all";

  return (
    <section className="history-panel" aria-label="Run history">
      <div className="section-heading">
        <h2>Run History</h2>
        <span>{filteredReports.length}{hasFilters ? ` / ${reports.length}` : ""}</span>
      </div>

      {reports.length > 0 ? (
        <div className="history-filters">
          <div className="history-search-box">
            <Search aria-hidden="true" />
            <input
              type="search"
              aria-label="Search run history"
              placeholder="Search tasks, URLs, or results..."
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
                  key={item.value}
                  type="button"
                  className={`filter-pill ${statusFilter === item.value ? "active" : ""}`}
                  onClick={() => setStatusFilter(item.value)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {domains.length > 1 ? (
              <select
                className="history-domain-select"
                aria-label="Filter by domain"
                value={domainFilter}
                onChange={(event) => setDomainFilter(event.target.value)}
              >
                <option value="all">All domains</option>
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

      <div className="history-toolbar">
        <p>Stored locally in this browser profile.</p>
        <button className="danger-button subtle-danger" disabled={!reports.length || running} onClick={() => void onClear()}>
          Clear
        </button>
      </div>

      {reports.length === 0 ? (
        <p className="empty-history">No saved runs yet.</p>
      ) : filteredReports.length === 0 ? (
        <p className="empty-history">No runs match your filters.</p>
      ) : null}

      <div className="run-report-list">
        {filteredReports.map((report) => {
          const progress = getRequirementProgress(report);
          const domain = extractDomain(report.startUrl);
          const tableCount = (report.extractedData || []).reduce(
            (sum, d) => sum + d.tables.length,
            0,
          );
          return (
            <article className="run-report" key={report.id}>
              <header className="run-report-header">
                <div className="run-report-meta">
                  <span className={`run-status ${report.status}`}>{formatStatus(report.status)}</span>
                  {domain ? <span className="run-domain-badge">{domain}</span> : null}
                  <time>{formatDate(report.startedAt)}</time>
                </div>
                <strong>{report.task}</strong>
              </header>

              <div className="run-report-metrics">
                <span>{progress.satisfied}/{progress.total} reqs</span>
                <span>{report.findings.length} findings</span>
                {tableCount > 0 ? <span>{tableCount} table{tableCount === 1 ? "" : "s"}</span> : null}
                <span>{report.usage.totalTokens.toLocaleString()} tokens</span>
              </div>

              {report.finalReport ? (
                <div className="run-report-output">
                  <Markdown text={report.finalReport} />
                </div>
              ) : report.failureReason ? (
                <p className="run-report-error">{report.failureReason}</p>
              ) : null}

              {report.findings.length ? (
                <details className="run-findings">
                  <summary>Findings ({report.findings.length})</summary>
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
                <button className="secondary-button" onClick={() => void copyReport(report)}>
                  {copiedId === report.id ? "Copied" : "Copy"}
                </button>
                <button
                  className="secondary-button button-with-icon"
                  title={tableCount > 0 ? "Export extracted tables as CSV" : "Export run report as CSV"}
                  onClick={() => exportCsv(report)}
                >
                  <FileSpreadsheet aria-hidden="true" />
                  CSV
                </button>
                <button
                  className="secondary-button button-with-icon"
                  title="Export full run report as JSON"
                  onClick={() => exportJson(report)}
                >
                  <FileJson aria-hidden="true" />
                  JSON
                </button>
                <button className="primary-button" disabled={running} onClick={() => void onRerun(report.task)}>
                  Run Again
                </button>
                <button className="danger-button subtle-danger" disabled={running} onClick={() => void onDelete(report.id)}>
                  Delete
                </button>
              </div>
            </article>
          );
        })}
      </div>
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
    `Status: ${formatStatus(report.status)}`,
    `Requirements: ${progress.satisfied}/${progress.total} satisfied`,
    report.finalReport ? `\n${report.finalReport}` : "",
    report.failureReason ? `\nReason: ${report.failureReason}` : "",
    ...findings,
  ].filter(Boolean).join("\n");
}

function formatStatus(status: RunReport["status"]): string {
  return status.replace("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(timestamp);
}
