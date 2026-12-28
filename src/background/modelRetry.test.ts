import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../shared/defaults";
import {
  ModelRequestCancelledError,
  requestAgentStep,
  requestStreamingText,
  setModelRequestTransport,
  type ModelHttpResponse,
  type ModelRequestNotice,
} from "./modelClient";
import { getRetryDelayMs } from "./modelRetry";

const settings = { ...DEFAULT_SETTINGS, apiKey: "key", apiBaseUrl: "https://llm.example/v1" };
const messages = [{ role: "user" as const, content: "Hello" }];

const failure = (status: number, extra: Partial<ModelHttpResponse> = {}): ModelHttpResponse => ({
  ok: false,
  status,
  statusText: "Error",
  responseText: "Server busy",
  ...extra,
});
const success: ModelHttpResponse = {
  ok: true,
  status: 200,
  statusText: "OK",
  responseText: JSON.stringify({
    choices: [
      {
        message: {
          content: JSON.stringify({
            mode: "browser",
            risk_level: "low",
            thought_summary: "Done",
            action: { type: "done", text: "Done" },
          }),
        },
      },
    ],
  }),
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  setModelRequestTransport(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function run(...outcomes: Array<ModelHttpResponse | Error>) {
  const transport = vi.fn(async () => {
    const next = outcomes.length > 1 ? outcomes.shift()! : outcomes[0];
    if (next instanceof Error) throw next;
    return next;
  });
  setModelRequestTransport(transport);
  const notices: ModelRequestNotice[] = [];
  const result = requestAgentStep(settings, messages, (notice) => notices.push(notice)).then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  await vi.advanceTimersByTimeAsync(200_000);
  return { ...(await result), transport, notices };
}

describe("transient model failures", () => {
  it.each([429, 500, 503, 529])("retries HTTP %s", async (status) => {
    const { value, transport, notices } = await run(failure(status), success);
    expect(value?.usage.attempts).toBe(2);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(notices).toMatchObject([{ kind: "transient-retry", attempt: 1, maxAttempts: 4 }]);
  });

  it("retries a failed connection", async () => {
    const { value, transport } = await run(new Error("Failed to fetch"), success);
    expect(value).toBeDefined();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("gives up after four attempts", async () => {
    const { error, transport } = await run(failure(500));
    expect(error).toMatchObject({ status: 500 });
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it("does not retry other errors", async () => {
    const { error, transport } = await run(new Error("The side panel closed during the model request."));
    expect(error).toBeInstanceOf(Error);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("follows the server's retry headers", () => {
    expect(getRetryDelayMs(failure(429, { retryAfter: "7" }), 0)).toBe(7_000);
    expect(getRetryDelayMs(failure(429, { retryAfter: "3600" }), 0)).toBeUndefined();
    expect(getRetryDelayMs(failure(500, { shouldRetry: "false" }), 0)).toBeUndefined();
    expect(getRetryDelayMs(failure(400), 0)).toBeUndefined();
    expect(
      getRetryDelayMs(failure(429, { responseText: '{"error":{"code":"insufficient_quota"}}' }), 0),
    ).toBeUndefined();
  });

  it("stops waiting when the task is stopped", async () => {
    setModelRequestTransport(vi.fn(async () => failure(429, { retryAfter: "30" })));
    const controller = new AbortController();
    const result = requestAgentStep(settings, messages, undefined, controller.signal);
    const rejected = expect(result).rejects.toBeInstanceOf(ModelRequestCancelledError);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await rejected;
  });

  it("retries a streamed answer only while nothing has been shown", async () => {
    const chunk = 'data: {"choices":[{"delta":{"content":"Hi"}}]}\n';
    const transport = vi
      .fn()
      .mockResolvedValueOnce(failure(503))
      .mockImplementationOnce(async (request) => {
        request.onChunk?.(chunk);
        throw new Error("network error");
      });
    setModelRequestTransport(transport);
    const onDelta = vi.fn();
    const rejected = expect(requestStreamingText(settings, messages, onDelta)).rejects.toThrow("network error");
    await vi.advanceTimersByTimeAsync(20_000);
    await rejected;
    expect(transport).toHaveBeenCalledTimes(2);
    expect(onDelta).toHaveBeenCalledTimes(1);
  });
});
