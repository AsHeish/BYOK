import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelRequestCancelledError } from "./modelClient";
import { extractPdfText } from "./pdfText";

const mocks = vi.hoisted(() => ({ readPdf: vi.fn() }));
vi.mock("./modelTransport", () => ({ readPdfThroughSidePanel: mocks.readPdf }));

const PLAIN_PDF = new TextEncoder().encode("BT (Plain text) Tj ET");

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PDF text extraction", () => {
  it("labels the pages that the side panel read", async () => {
    mocks.readPdf.mockResolvedValue({
      pageCount: 30,
      pages: ["Invoice total 420", "", "Due in May"],
    });

    expect(
      await extractPdfText(PLAIN_PDF, new AbortController().signal, 7),
    ).toEqual({
      text: "Page 1: Invoice total 420\nPage 3: Due in May",
      pageCount: 30,
      extractedPages: 3,
      engine: "pdfjs",
    });
    expect(mocks.readPdf).toHaveBeenCalledWith(
      PLAIN_PDF,
      { maxPages: 20, maxChars: 30_000 },
      expect.any(AbortSignal),
      7,
    );
  });

  it("falls back to simple extraction when the side panel fails", async () => {
    mocks.readPdf.mockRejectedValue(new Error("The side panel closed"));

    expect(
      await extractPdfText(PLAIN_PDF, new AbortController().signal),
    ).toEqual({
      text: "Plain text",
      engine: "fallback",
      warning: "The side panel closed",
    });
  });

  it("falls back when reading takes too long", async () => {
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    mocks.readPdf.mockImplementation(async (_bytes, _limits, signal) =>
      signal.throwIfAborted(),
    );

    const result = await extractPdfText(
      PLAIN_PDF,
      new AbortController().signal,
    );
    expect(result.engine).toBe("fallback");
  });

  it("does not fall back after the run was stopped", async () => {
    mocks.readPdf.mockImplementation(async (_bytes, _limits, signal) =>
      signal.throwIfAborted(),
    );

    await expect(
      extractPdfText(PLAIN_PDF, AbortSignal.abort()),
    ).rejects.toBeInstanceOf(ModelRequestCancelledError);
  });
});
