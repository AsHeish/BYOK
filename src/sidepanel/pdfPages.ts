import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { dataUrlToUint8Array } from "../shared/fileData";
import type {
  ModelTransportReadPdfRequest,
  PdfPages,
} from "../shared/modelTransport";

export async function readPdfPages(
  request: ModelTransportReadPdfRequest,
  signal: AbortSignal,
): Promise<PdfPages> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  signal.throwIfAborted();
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const loadingTask = pdfjs.getDocument({
    data: dataUrlToUint8Array(request.dataUrl),
    disableFontFace: true,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  const stop = () => void loadingTask.destroy();
  signal.addEventListener("abort", stop, { once: true });

  try {
    const pdf = await loadingTask.promise;
    const pageLimit = Math.min(pdf.numPages, request.maxPages);
    const pages: string[] = [];
    let characters = 0;
    while (pages.length < pageLimit && characters < request.maxChars) {
      const page = await pdf.getPage(pages.length + 1);
      const { items } = await page.getTextContent();
      const text = items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      pages.push(text);
      characters += text.length;
    }
    return { pageCount: pdf.numPages, pages };
  } finally {
    signal.removeEventListener("abort", stop);
    await loadingTask.destroy();
  }
}
