import { describe, expect, it } from "vitest";
import {
  extractDomain,
  runReportToCsv,
  runReportToJson,
  tablesToCsv,
} from "./exportData";
import type { ExtractedPageData, RunReport } from "./types";

function baseReport(overrides: Partial<RunReport> = {}): RunReport {
  return {
    id: "run-1",
    task: "Compare pricing",
    status: "completed",
    startUrl: "https://www.example.com/pricing",
    requirements: [],
    evidence: [],
    findings: [],
    usage: {
      requestCount: 1,
      successfulRequestCount: 1,
      cacheHitRequestCount: 0,
      promptTokens: 100,
      cachedPromptTokens: 0,
      completionTokens: 50,
      totalTokens: 150,
      totalLatencyMs: 500,
      costConfigured: false,
    },
    startedAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe("exportData", () => {
  it("exports extracted tables to RFC-4180 CSV with proper escaping", () => {
    const extracted: ExtractedPageData[] = [
      {
        url: "https://example.com/pricing",
        title: "Pricing",
        headings: [],
        links: [],
        tables: [
          {
            caption: "Plans",
            headers: ["Plan", "Price, USD", "Notes"],
            rows: [
              ["Starter", "$0", 'Free "forever"'],
              ["Pro", "$20", "Includes\npriority support"],
            ],
          },
        ],
        forms: [],
        text: "",
      },
    ];

    const csv = tablesToCsv(extracted);
    expect(csv).toContain("Plans");
    expect(csv).toContain('Plan,"Price, USD",Notes');
    expect(csv).toContain('Starter,$0,"Free ""forever"""');
    expect(csv).toContain('"Includes\npriority support"');
  });

  it("falls back to findings CSV when no tables or links were extracted", () => {
    const report = baseReport({
      findings: [
        {
          id: "f1",
          tabAlias: "tab-1",
          label: "Summary",
          text: "Pro plan is $20/mo",
          createdAt: 1500,
        },
      ],
    });
    const csv = runReportToCsv(report);
    expect(csv).toContain("Task,Status,URL,Finding Label,Finding Text,Total Tokens");
    expect(csv).toContain("Compare pricing,completed,https://www.example.com/pricing,Summary,Pro plan is $20/mo,150");
  });

  it("serializes run report to pretty JSON and strips www from domains", () => {
    const report = baseReport({ finalReport: "All done" });
    const parsed = JSON.parse(runReportToJson(report)) as RunReport;
    expect(parsed.id).toBe("run-1");
    expect(parsed.finalReport).toBe("All done");
    expect(extractDomain("https://www.GitHub.com/org/repo")).toBe("github.com");
    expect(extractDomain("not-a-url")).toBe("");
  });
});
