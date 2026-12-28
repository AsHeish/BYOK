import { useEffect, useRef } from "react";
import { parseElementId } from "../../shared/frames";
import type { AgentLogEntry } from "../../shared/types";
import { Markdown } from "./Markdown";

interface ActionLogProps {
  logs: AgentLogEntry[];
}

export function ActionLog({ logs }: ActionLogProps) {
  const listRef = useRef<HTMLOListElement | null>(null);

  useEffect(() => {
    listRef.current?.scrollTo({
      top: listRef.current.scrollHeight,
      behavior: "smooth"
    });
  }, [logs.length]);

  return (
    <section className="panel log-panel" aria-label="Action log">
      <div className="section-heading">
        <h2>Every step</h2>
        <span>{logs.length}</span>
      </div>
      <ol ref={listRef}>
        {logs.length === 0 ? <li className="empty-log">No actions yet.</li> : null}
        {logs.map((entry) => (
          <li key={entry.id}
            tabIndex={entry.target ? 0 : undefined}
            onMouseEnter={() => showOnPage(entry)}
            onFocus={() => showOnPage(entry)}
            className={`log-entry ${entry.level}`}>
            <div className="log-meta">
              <time>{formatTime(entry.timestamp)}</time>
              <span>{entry.level}</span>
            </div>
            <div className="log-message">
              <Markdown text={entry.message} />
            </div>
            {entry.details ? (
              <details className="log-details">
                <summary>Model output</summary>
                <pre>{entry.details}</pre>
              </details>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(timestamp);
}

export function showOnPage({ target }: AgentLogEntry): void {
  if (!target) return;
  const { tabId, fingerprint } = target;
  const { frameId, elementId } = parseElementId(target.elementId);
  void chrome.tabs.sendMessage(tabId, { type: "CONTENT_HIGHLIGHT", elementId, fingerprint }, { frameId }).catch(() => undefined);
}
