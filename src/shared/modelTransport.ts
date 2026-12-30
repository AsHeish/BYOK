export const MODEL_TRANSPORT_PORT_NAME = "byok-model-transport";
export const MODEL_TRANSPORT_HEARTBEAT_MS = 10_000;

export function getModelTransportPortName(windowId?: number): string {
  return windowId === undefined
    ? MODEL_TRANSPORT_PORT_NAME
    : `${MODEL_TRANSPORT_PORT_NAME}:${windowId}`;
}

export function isModelTransportPortName(name: string): boolean {
  return name === MODEL_TRANSPORT_PORT_NAME || name.startsWith(`${MODEL_TRANSPORT_PORT_NAME}:`);
}

export interface ModelTransportFetchRequest {
  type: "MODEL_TRANSPORT_FETCH";
  requestId: string;
  endpoint: string;
  headers: Record<string, string>;
  body: string;
  stream?: boolean;
}

export interface PdfReadLimits {
  maxPages: number;
  maxChars: number;
}

export interface ModelTransportReadPdfRequest extends PdfReadLimits {
  type: "MODEL_TRANSPORT_READ_PDF";
  requestId: string;
  dataUrl: string;
}

export interface ModelTransportCancelRequest {
  type: "MODEL_TRANSPORT_CANCEL";
  requestId: string;
}

export interface ModelTransportStreamChunk {
  type: "MODEL_TRANSPORT_STREAM_CHUNK";
  requestId: string;
  chunk: string;
}

export interface ModelTransportFetchResult {
  type: "MODEL_TRANSPORT_RESULT";
  requestId: string;
  response: {
    ok: boolean;
    status: number;
    statusText: string;
    responseText: string;
    retryAfter?: string;
    shouldRetry?: string;
  };
}

export interface PdfPages {
  pageCount: number;
  pages: string[];
}

export interface ModelTransportPdfResult {
  type: "MODEL_TRANSPORT_PDF_RESULT";
  requestId: string;
  pdf: PdfPages;
}

export interface ModelTransportFetchError {
  type: "MODEL_TRANSPORT_ERROR";
  requestId: string;
  message: string;
}

export interface ModelTransportHeartbeat {
  type: "MODEL_TRANSPORT_HEARTBEAT";
}

export type BackgroundToModelTransportMessage =
  | ModelTransportFetchRequest
  | ModelTransportReadPdfRequest
  | ModelTransportCancelRequest;

export type ModelTransportToBackgroundMessage =
  | ModelTransportStreamChunk
  | ModelTransportFetchResult
  | ModelTransportPdfResult
  | ModelTransportFetchError
  | ModelTransportHeartbeat;
export function readRetryHeaders(response: Response): {
  retryAfter?: string;
  shouldRetry?: string;
} {
  if (response.ok) return {};
  return {
    retryAfter: response.headers?.get("retry-after") ?? undefined,
    shouldRetry: response.headers?.get("x-should-retry") ?? undefined,
  };
}
