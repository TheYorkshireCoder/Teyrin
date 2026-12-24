import { useState } from "react";
import type { FormEvent } from "react";

import { proposalStatusLabel } from "../collab-client.js";
import type { RoomState, TerminalRun } from "../collab-client.js";

interface LiveCodePanelProps {
  readonly state: RoomState;
  readonly canWrite: boolean;
  readonly hostLive: boolean;
  readonly onPropose: (command: string) => Promise<void>;
}

function diffLineClass(line: string): string {
  if (line.startsWith("@@")) return "diff__line diff__line--hunk";
  if (line.startsWith("+") && !line.startsWith("+++")) {
    return "diff__line diff__line--add";
  }
  if (line.startsWith("-") && !line.startsWith("---")) {
    return "diff__line diff__line--del";
  }
  return "diff__line";
}

function TerminalView({ run }: { readonly run: TerminalRun }) {
  return (
    <section className="terminal" aria-label={`Terminal run ${run.runId}`}>
      <header className="terminal__head">
        <span className="mono">{run.runId}</span>
        {run.stopped ? (
          <span className="pill pill--warning">Stopped</span>
        ) : null}
        {run.truncated ? (
          <span className="muted">older output trimmed</span>
        ) : null}
      </header>
      <pre className="terminal__body">
        {run.chunks.map((chunk) => (
          <span
            key={chunk.seq}
            className={chunk.stream === "stderr" ? "terminal__err" : undefined}
          >
            {chunk.text}
          </span>
        ))}
      </pre>
    </section>
  );
}

/** Synced hunk diffs, live terminal output and collaborator proposals. */
export function LiveCodePanel({
  state,
  canWrite,
  hostLive,
  onPropose,
}: LiveCodePanelProps) {
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || command.trim() === "") return;
    setBusy(true);
    setError(null);
    try {
      await onPropose(command);
      setCommand("");
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "Could not propose.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="live">
      <section className="card" aria-label="Proposals">
        <h3>Proposals</h3>
        {state.proposals.length === 0 ? (
          <p className="muted">
            No proposals yet. Anything that changes code, runs commands or
            leaves the host PC waits for the host&apos;s approval.
          </p>
        ) : (
          <ul className="list">
            {state.proposals.map((entry) => (
              <li key={entry.proposal.id} className="proposal">
                <div className="row">
                  <strong>{entry.proposal.actor.displayName}</strong>
                  <span className="muted mono">
                    {entry.proposal.actionKind}
                  </span>
                  <span
                    className={`pill pill--${
                      entry.status === "pending"
                        ? "warning"
                        : entry.status === "denied"
                          ? "danger"
                          : "success"
                    }`}
                  >
                    {proposalStatusLabel(entry.status)}
                  </span>
                </div>
                <pre className="code">{entry.proposal.preview.text}</pre>
                {entry.resolvedBy ? (
                  <p className="muted">
                    Decided by {entry.resolvedBy.displayName}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <form className="row" onSubmit={(event) => void submit(event)}>
          <input
            className="grow mono"
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            placeholder={
              canWrite
                ? "Propose a command, e.g. pnpm test"
                : "Viewers cannot propose commands"
            }
            disabled={!canWrite || busy}
            aria-label="Command to propose"
            spellCheck={false}
          />
          <button
            type="submit"
            className="btn"
            disabled={!canWrite || busy || command.trim() === ""}
          >
            Propose to host
          </button>
        </form>
        {!hostLive && canWrite ? (
          <p className="muted">
            The host PC is not live right now. Proposals wait in the room until
            it is back.
          </p>
        ) : null}
        {error ? (
          <p className="banner banner--danger" role="alert">
            {error}
          </p>
        ) : null}
      </section>

      <section className="card" aria-label="Code diffs">
        <h3>Code diff</h3>
        {state.diffs.length === 0 ? (
          <p className="muted">No code changes have been shared yet.</p>
        ) : (
          state.diffs.map((diff) => (
            <article key={diff.path} className="diff">
              <header className="diff__head">
                <span className="mono">{diff.path}</span>
                <span className="muted">
                  {diff.author.displayName}
                  {diff.checkpointId
                    ? ` · checkpoint ${diff.checkpointId}`
                    : ""}
                </span>
              </header>
              <pre className="diff__body">
                {diff.unifiedDiff.split("\n").map((line, index) => (
                  <span key={index} className={diffLineClass(line)}>
                    {line}
                    {"\n"}
                  </span>
                ))}
              </pre>
            </article>
          ))
        )}
      </section>

      <section className="card" aria-label="Terminal">
        <h3>Terminal</h3>
        {state.terminals.length === 0 ? (
          <p className="muted">No terminal output yet.</p>
        ) : (
          state.terminals.map((run) => (
            <TerminalView key={run.runId} run={run} />
          ))
        )}
      </section>
    </div>
  );
}
