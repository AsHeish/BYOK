import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  hasRequiredCredentials,
  resolveRoleSettings,
} from "../shared/defaults";
import type { AgentSettings } from "../shared/types";
import {
  requestAgentStep,
  requestStreamingText,
  setModelRequestTransport,
  testModelConnection,
  type ModelHttpRequest,
} from "./modelClient";

afterEach(() => {
  setModelRequestTransport(undefined);
  vi.restoreAllMocks();
});

describe("Anthropic, local providers, streaming, and per-role routing", () => {
  it("sends native Anthropic Messages API requests with cache_control and parses usage", async () => {
    let captured: ModelHttpRequest | undefined;
    setModelRequestTransport(async (req) => {
      captured = req;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        responseText: JSON.stringify({
          stop_reason: "end_turn",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                mode: "chat",
                thought_summary: "Answered directly",
                risk_level: "low",
                action: { type: "done", outcome: "completed", text: "Hello from Claude!" },
              }),
            },
          ],
          usage: {
            input_tokens: 120,
            output_tokens: 25,
            cache_read_input_tokens: 80,
          },
        }),
      };
    });

    const settings: AgentSettings = {
      ...DEFAULT_SETTINGS,
      provider: "anthropic",
      apiBaseUrl: "https://api.anthropic.com/v1",
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-20250514",
      promptCacheMode: "auto",
    };

    const { response, usage } = await requestAgentStep(settings, [
      { role: "system", content: "System instructions" },
      { role: "user", content: "Hi" },
    ]);

    expect(captured?.endpoint).toBe("https://api.anthropic.com/v1/messages");
    expect(captured?.headers["x-api-key"]).toBe("sk-ant-test");
    expect(captured?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(captured?.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    const parsedBody = JSON.parse(captured!.body) as {
      system: Array<{ cache_control?: { type: string } }>;
    };
    expect(parsedBody.system[0].cache_control?.type).toBe("ephemeral");
    expect(response.mode).toBe("chat");
    expect(response.actions?.[0].text).toBe("Hello from Claude!");
    expect(usage.promptTokens).toBe(120);
    expect(usage.cachedPromptTokens).toBe(80);
    expect(usage.completionTokens).toBe(25);
  });

  it("allows local Ollama and LM Studio providers without an API key", async () => {
    const ollamaSettings: AgentSettings = {
      ...DEFAULT_SETTINGS,
      provider: "ollama",
      apiBaseUrl: "http://localhost:11434/v1",
      apiKey: "",
      model: "llama3.2",
    };
    expect(hasRequiredCredentials(ollamaSettings)).toBe(true);

    let captured: ModelHttpRequest | undefined;
    setModelRequestTransport(async (req) => {
      captured = req;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        responseText: JSON.stringify({
          choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
        }),
      };
    });

    const result = await testModelConnection(ollamaSettings);
    expect(result.ok).toBe(true);
    expect(captured?.endpoint).toBe("http://localhost:11434/v1/chat/completions");
    expect(captured?.headers.Authorization).toBeUndefined();
  });

  it("streams SSE deltas for OpenAI chat completions and Anthropic messages", async () => {
    setModelRequestTransport(async (req) => {
      req.onChunk?.('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
      req.onChunk?.('data: {"choices":[{"delta":{"content":"world!"}}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n');
      req.onChunk?.("data: [DONE]\n\n");
      return { ok: true, status: 200, statusText: "OK", responseText: "" };
    });

    const deltas: string[] = [];
    const openaiResult = await requestStreamingText(
      { ...DEFAULT_SETTINGS, provider: "groq", apiBaseUrl: "https://api.groq.com/openai/v1", apiKey: "gsk-test", model: "llama-3.3-70b-versatile" },
      [{ role: "user", content: "Say hi" }],
      (delta) => deltas.push(delta),
    );
    expect(deltas).toEqual(["Hello ", "world!"]);
    expect(openaiResult.text).toBe("Hello world!");
    expect(openaiResult.usage.totalTokens).toBe(12);

    setModelRequestTransport(async (req) => {
      req.onChunk?.('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":40,"cache_read_input_tokens":20}}}\n\n');
      req.onChunk?.('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude "}}\n\n');
      req.onChunk?.('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"streams."}}\n\n');
      req.onChunk?.('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n');
      return { ok: true, status: 200, statusText: "OK", responseText: "" };
    });

    const claudeDeltas: string[] = [];
    const claudeResult = await requestStreamingText(
      { ...DEFAULT_SETTINGS, provider: "anthropic", apiBaseUrl: "https://api.anthropic.com/v1", apiKey: "sk-ant-test", model: "claude-sonnet-4-20250514" },
      [{ role: "user", content: "Say hi" }],
      (delta) => claudeDeltas.push(delta),
    );
    expect(claudeDeltas).toEqual(["Claude ", "streams."]);
    expect(claudeResult.text).toBe("Claude streams.");
    expect(claudeResult.usage.promptTokens).toBe(40);
    expect(claudeResult.usage.cachedPromptTokens).toBe(20);
    expect(claudeResult.usage.completionTokens).toBe(5);
  });

  it("routes synthesis role to synthesisModel when configured", () => {
    const settings: AgentSettings = {
      ...DEFAULT_SETTINGS,
      model: "gpt-4o-mini",
      synthesisModel: "gpt-4.1",
    };
    expect(resolveRoleSettings(settings, "navigation").model).toBe("gpt-4o-mini");
    expect(resolveRoleSettings(settings, "synthesis").model).toBe("gpt-4.1");
    expect(
      resolveRoleSettings({ ...settings, synthesisModel: undefined }, "synthesis").model,
    ).toBe("gpt-4o-mini");
  });
});
