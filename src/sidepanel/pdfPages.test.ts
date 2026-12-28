import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { bytesToDataUrl } from "../shared/fileData";
import { readPdfPages } from "./pdfPages";

// Vite turns the worker into a URL of the extension. Node needs a file URL instead.
vi.mock("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url", async () => {
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const path = createRequire(import.meta.url).resolve(
    "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
  );
  return { default: pathToFileURL(path).href };
});

// Loading PDF.js for the first time can be slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

function request(bytes: Uint8Array, limits = {}) {
  return {
    type: "MODEL_TRANSPORT_READ_PDF" as const,
    requestId: "pdf-1",
    dataUrl: bytesToDataUrl(bytes),
    maxPages: 20,
    maxChars: 30_000,
    ...limits,
  };
}

describe("PDF reading in the side panel", () => {
  it("reads compressed page text", async () => {
    const pdf = createPdf(["Invoice total 420 EUR", "", "Payment due in May"]);
    expect(Buffer.from(pdf).toString("latin1")).not.toContain("Invoice");

    expect(
      await readPdfPages(request(pdf), new AbortController().signal),
    ).toEqual({
      pageCount: 3,
      pages: ["Invoice total 420 EUR", "", "Payment due in May"],
    });
  });

  it.each([
    ["page", { maxPages: 2 }, 2],
    ["character", { maxChars: 5 }, 1],
  ])("stops at the %s limit", async (_name, limits, pagesRead) => {
    const pdf = createPdf(["First page", "Second page", "Third page"]);
    const result = await readPdfPages(
      request(pdf, limits),
      new AbortController().signal,
    );
    expect(result.pageCount).toBe(3);
    expect(result.pages).toHaveLength(pagesRead);
  });

  it("rejects files that are not PDFs", async () => {
    const bytes = new TextEncoder().encode("<html>Sign in</html>");
    await expect(
      readPdfPages(request(bytes), new AbortController().signal),
    ).rejects.toThrow();
  });

  it("does not start after the run was stopped", async () => {
    await expect(
      readPdfPages(request(createPdf(["Text"])), AbortSignal.abort()),
    ).rejects.toThrow();
  });

  it("stops reading when the run is stopped", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const listen = signal.addEventListener.bind(signal);
    vi.spyOn(signal, "addEventListener").mockImplementation(
      (...args: Parameters<typeof listen>) => {
        listen(...args);
        controller.abort();
      },
    );
    await expect(
      readPdfPages(request(createPdf(["Text"])), signal),
    ).rejects.toThrow();
  });
});

// Creates a PDF whose page streams are compressed, as in most real files.
function createPdf(pageTexts: string[]): Uint8Array {
  const pageId = (index: number) => 4 + index * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pageTexts.length} /Kids [${pageTexts
      .map((_, index) => `${pageId(index)} 0 R`)
      .join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pageTexts.flatMap((text, index) => {
      const stream = deflateSync(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`);
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId(index) + 1} 0 R >>`,
        `<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n${stream.toString("latin1")}\nendstream`,
      ];
    }),
  ];

  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return String(offset).padStart(10, "0");
  });
  const tableOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((offset) => `${offset} 00000 n \n`)
    .join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${tableOffset}\n%%EOF`;
  return new Uint8Array(Buffer.from(pdf, "latin1"));
}
