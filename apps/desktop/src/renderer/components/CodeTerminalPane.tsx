import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";

import { Icon } from "../components";
import { stripAnsi } from "../types/app";

export interface CodeTerminalPaneProps {
  readonly buffer: string;
  readonly busy: boolean;
  readonly onClearBuffer: () => void;
  readonly onRefreshProcesses: () => void;
  readonly onStartShell: () => void;
  readonly onStopProcess: (processId: string) => void;
  readonly onStopShell: () => void;
  readonly onWriteShell: (data: string) => void;
  readonly processes: readonly CodeBackgroundProcessView[];
  readonly shellRunning: boolean;
}

export function CodeTerminalPane({
  buffer,
  busy,
  onClearBuffer,
  onRefreshProcesses,
  onStartShell,
  onStopProcess,
  onStopShell,
  onWriteShell,
  processes,
  shellRunning,
}: CodeTerminalPaneProps) {
  const [commandInput, setCommandInput] = useState("");
  const outputRef = useRef<HTMLPreElement | null>(null);
  const cleanBuffer = useMemo(() => stripAnsi(buffer), [buffer]);

  useEffect(() => {
    const el = outputRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [cleanBuffer]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!shellRunning || busy) return;
    onWriteShell(`${commandInput}\n`);
    setCommandInput("");
  }

  return (
    <div className="code-terminal-layout">
      <section
        aria-labelledby="code-terminal-heading"
        className="panel-card code-terminal-card"
      >
        <div className="panel-card__head">
          <div className="code-terminal-title">
            <h2 id="code-terminal-heading">Sandbox Terminal</h2>
            <span
              className={`code-status-pill ${shellRunning ? "code-status-pill--added" : "code-status-pill--neutral"}`}
            >
              {shellRunning ? "Terminal running" : "Terminal stopped"}
            </span>
          </div>
          <div className="code-toolbar-actions">
            {shellRunning ? (
              <>
                <button
                  aria-label="Interrupt (Ctrl+C)"
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => onWriteShell("\x03")}
                  title="Interrupt (Ctrl+C / SIGINT)"
                  type="button"
                >
                  Ctrl+C
                </button>
                <button
                  className="secondary-button danger-button"
                  disabled={busy}
                  onClick={onStopShell}
                  type="button"
                >
                  <Icon name="stop" />
                  <span>Stop terminal</span>
                </button>
              </>
            ) : (
              <button
                className="primary-button"
                disabled={busy}
                onClick={onStartShell}
                type="button"
              >
                <Icon name="play" />
                <span>Start terminal</span>
              </button>
            )}
            <button
              className="secondary-button"
              disabled={busy || !buffer}
              onClick={onClearBuffer}
              type="button"
            >
              Clear
            </button>
          </div>
        </div>

        <pre
          aria-label="Terminal output"
          className="code-terminal-output"
          ref={outputRef}
        >
          <code>
            {cleanBuffer ||
              "Start the sandbox shell or run a command to see live streaming output here."}
          </code>
        </pre>

        <form className="code-terminal-input-row" onSubmit={handleSubmit}>
          <label className="sr-only" htmlFor="code-terminal-command">
            Terminal command
          </label>
          <input
            aria-label="Terminal command"
            className="code-terminal-input"
            disabled={!shellRunning || busy}
            id="code-terminal-command"
            onChange={(event) => setCommandInput(event.target.value)}
            placeholder={
              shellRunning
                ? "Type a command and press Enter (or press Enter for newline)…"
                : "Start the shell to run interactive commands"
            }
            type="text"
            value={commandInput}
          />
          <button
            className="primary-button"
            disabled={!shellRunning || busy}
            type="submit"
          >
            Send
          </button>
        </form>
      </section>

      <section aria-labelledby="code-processes-heading" className="panel-card">
        <div className="panel-card__head">
          <h2 id="code-processes-heading">Background Processes</h2>
          <button
            className="secondary-button"
            disabled={busy}
            onClick={onRefreshProcesses}
            type="button"
          >
            <Icon name="refresh" />
            <span>Refresh</span>
          </button>
        </div>

        {processes.length === 0 ? (
          <p className="muted">
            No background processes running in this workspace.
          </p>
        ) : (
          <ul className="item-list">
            {processes.map((proc) => (
              <li className="item-row" key={proc.id}>
                <div className="item-row__main">
                  <div className="code-inline-meta">
                    <strong>{proc.label}</strong>
                    <span
                      className={`code-status-pill ${
                        proc.status === "running"
                          ? "code-status-pill--added"
                          : proc.status === "exited"
                            ? "code-status-pill--modified"
                            : "code-status-pill--neutral"
                      }`}
                    >
                      {proc.status}
                      {proc.exitCode !== undefined ? ` (${proc.exitCode})` : ""}
                    </span>
                  </div>
                  <code className="code-mono-sub">{proc.command}</code>
                </div>
                {proc.status === "running" && (
                  <div className="item-row__actions">
                    <button
                      className="secondary-button danger-button"
                      disabled={busy}
                      onClick={() => onStopProcess(proc.id)}
                      type="button"
                    >
                      Stop
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
