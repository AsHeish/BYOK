import type { ExtractedPageData, RunReport } from "./types";

export function escapeCsvCell(value: unknown): string {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function tablesToCsv(extractedList: ExtractedPageData[]): string {
  const rows: string[] = [];
  for (const data of extractedList) {
    for (let tIdx = 0; tIdx < data.tables.length; tIdx += 1) {
      const table = data.tables[tIdx];
      if (rows.length > 0) rows.push("");
      if (table.caption || extractedList.length > 1) {
        rows.push(
          escapeCsvCell(
            table.caption || `${data.title || data.url} (Table ${tIdx + 1})`,
          ),
        );
      }
      if (table.headers.length > 0) {
        rows.push(table.headers.map(escapeCsvCell).join(","));
      }
      for (const row of table.rows) {
        rows.push(row.map(escapeCsvCell).join(","));
      }
    }
  }
  return rows.join("\r\n");
}

export function runReportToCsv(report: RunReport): string {
  if (report.extractedData?.some((d) => d.tables.length > 0)) {
    return tablesToCsv(report.extractedData);
  }
  if (report.extractedData?.some((d) => d.links.length > 0)) {
    const header = ["Page", "Link Text", "URL"].map(escapeCsvCell).join(",");
    const lines = [header];
    for (const data of report.extractedData) {
      for (const link of data.links) {
        lines.push(
          [data.title || data.url, link.text, link.href]
            .map(escapeCsvCell)
            .join(","),
        );
      }
    }
    return lines.join("\r\n");
  }
  const header = [
    "Task",
    "Status",
    "URL",
    "Finding Label",
    "Finding Text",
    "Total Tokens",
  ]
    .map(escapeCsvCell)
    .join(",");
  if (report.findings.length > 0) {
    return [
      header,
      ...report.findings.map((f) =>
        [
          report.task,
          report.status,
          f.url || report.startUrl,
          f.label,
          f.text,
          report.usage.totalTokens,
        ]
          .map(escapeCsvCell)
          .join(","),
      ),
    ].join("\r\n");
  }
  return [
    header,
    [
      report.task,
      report.status,
      report.startUrl,
      "Final Report",
      report.finalReport || report.failureReason || "",
      report.usage.totalTokens,
    ]
      .map(escapeCsvCell)
      .join(","),
  ].join("\r\n");
}

export function runReportToJson(report: RunReport): string {
  return JSON.stringify(report, null, 2);
}

export function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}
