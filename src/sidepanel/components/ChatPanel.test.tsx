import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { JevSettings } from "../../shared/types";
import { ChatPanel, ModelRetryIndicator } from "./ChatPanel";

function renderChat(jevMode?: JevSettings["mode"], hasJevKey = true, disabled = false) {
  return renderToStaticMarkup(<ChatPanel
    messages={[]}
    running={false}
    waitingForModel={false}
    disabled={disabled}
    model="planner-model"
    jevMode={jevMode}
    hasJevKey={hasJevKey}
    onSend={async () => undefined}
    onRerun={async () => undefined}
    onStop={async () => undefined}
    onClear={async () => undefined}
  />);
}

describe("Jev in the chat", () => {
  it.each([undefined, "off"] as const)("labels the model plainly when Jev is %s", (mode) => {
    const markup = renderChat(mode);
    expect(markup).toContain("Model:");
  });

  it.each([["fast", "Jev + "], ["shadow", "Jev (shadow) + "]] as const)("names Jev beside the model in %s mode", (mode, label) => {
    const markup = renderChat(mode);
    expect(markup).not.toContain('role="note"');
    expect(markup.replaceAll("<!-- -->", "")).toContain(`Model: ${label}planner-model`);
  });

  it("treats a mode without a Jev key as LLM-only", () => {
    const markup = renderChat("fast", false, true);
    expect(markup).not.toContain("Jev + ");
    expect(markup).toContain("Model:");
    expect(markup).toContain("Add an API key in Settings.");
    expect(markup).not.toContain("Jev cannot run alone");
  });

  it("explains why an LLM key is required even with a Jev key", () => {
    expect(renderChat("fast", true, true)).toContain("Add an LLM API key in Settings. Jev cannot run alone.");
  });
});

describe("model retry indicator", () => {
  it("tells the user that a timeout is being retried", () => {
    const markup = renderToStaticMarkup(
      <ModelRetryIndicator
        status={{
          message: "The model did not respond within 60s on attempt 1 of 4. Retrying the same step now.",
          attempt: 1,
          maxAttempts: 4,
        }}
      />,
    );

    expect(markup).toContain("Model timed out. Retrying request...");
    expect(markup).toContain("The model did not respond within 60s");
    expect(markup).toContain("2/4");
    expect(markup).toContain('role="status"');
  });
});