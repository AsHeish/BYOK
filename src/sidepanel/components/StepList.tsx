import { useState } from "react";
import type { AgentLogEntry } from "../../shared/types";
import { showOnPage } from "./ActionLog";

const VISIBLE_STEPS = 5;

// Shows what the agent has done so far. Pointing at a step highlights it on the page.
export function StepList({ steps, status }: { steps: AgentLogEntry[]; status: string }) {
  const [showAll, setShowAll] = useState(false);
  const hiddenCount = showAll ? 0 : Math.max(0, steps.length - VISIBLE_STEPS);

  return (
    <div className="step-list" role="group" aria-label="Steps so far">
      {hiddenCount > 0 ? (
        <button type="button" className="text-button" onClick={() => setShowAll(true)}>
          Show {hiddenCount} earlier {hiddenCount === 1 ? "step" : "steps"}
        </button>
      ) : null}
      {steps.length > 0 ? (
        <ol start={hiddenCount + 1}>
          {steps.slice(hiddenCount).map((step) => (
            <li
              key={step.id}
              tabIndex={step.target ? 0 : undefined}
              onMouseEnter={() => showOnPage(step)}
              onFocus={() => showOnPage(step)}
            >
              {step.message}
            </li>
          ))}
        </ol>
      ) : null}
      <p className="step-now" role="status">
        <span className="step-dot" aria-hidden="true" />
        {status}
      </p>
    </div>
  );
}
