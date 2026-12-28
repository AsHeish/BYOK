import type { ModelHttpResponse } from "./modelClient";

// Retries after the first attempt, for failures that usually pass on their own.
export const MAX_TRANSIENT_RETRIES = 3;
const BASE_DELAY_MS = 500;
const MAX_BACKOFF_MS = 8_000;
// A longer wait than this is better reported to the user than sat through.
const MAX_RETRY_AFTER_MS = 60_000;
const SPEND_LIMIT = /insufficient_quota|spend(ing)?[ _-]?(limit|cap)/i;
const NETWORK_ERROR = /failed to fetch|network ?error|fetch failed|ERR_[A-Z_]+|ECONN[A-Z]+/i;

// The side-panel transport passes on only the message of a failed fetch.
export function isNetworkError(error: unknown): boolean {
  return error instanceof Error && NETWORK_ERROR.test(error.message);
}

// Undefined when the response should not be retried.
export function getRetryDelayMs(
  response: ModelHttpResponse,
  retriesSoFar: number,
): number | undefined {
  const { ok, status, shouldRetry, retryAfter, responseText } = response;
  if (ok || shouldRetry === "false") return undefined;
  const transient =
    status === 408 || status === 409 || status === 429 || status >= 500;
  if (!transient && shouldRetry !== "true") return undefined;

  const requested = parseRetryAfterMs(retryAfter);
  if (requested !== undefined) {
    return requested <= MAX_RETRY_AFTER_MS ? requested : undefined;
  }
  if (status === 429 && SPEND_LIMIT.test(responseText)) return undefined;
  return getBackoffMs(retriesSoFar);
}

export function getBackoffMs(retriesSoFar: number): number {
  const delay = Math.min(BASE_DELAY_MS * 2 ** retriesSoFar, MAX_BACKOFF_MS);
  // Jitter keeps parallel workers from retrying at the same instant.
  return Math.round(delay * (0.75 + Math.random() * 0.25));
}

function parseRetryAfterMs(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}
