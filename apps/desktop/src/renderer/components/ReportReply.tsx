import { useEffect, useState } from "react";
import type { FormEvent } from "react";

import "../styles/pages.css";

import { Dialog } from "../components";
import { errorMessage } from "../types/app";
import { SettingRow } from "./settings/SettingRow";
import { Switch } from "./Switch";

/** The same reasons, in the same words, as the phone apps. */
const REASONS = [
  ["harmful", "Harmful or dangerous"],
  ["hateful", "Hateful or abusive"],
  ["sexual", "Sexual content"],
  ["wrong", "Wrong or misleading"],
  ["other", "Something else"],
] as const;

const MAX_NOTE_CHARS = 1_000;

interface ReportBridge {
  readonly get: () => Promise<{ readonly canReportReplies?: boolean }>;
  readonly reportReply?: (input: {
    readonly note: string;
    readonly reason: string;
    readonly reply?: string;
  }) => Promise<unknown>;
}

function reportBridge(): ReportBridge | undefined {
  return (window.teyrin as { readonly about?: ReportBridge } | undefined)
    ?.about;
}

/** Left out of a build that has nowhere to send a report. */
export function ReportReplyButton({ onOpen }: { readonly onOpen: () => void }) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let here = true;
    void reportBridge()
      ?.get()
      .then((about) => {
        if (here) setAvailable(about.canReportReplies === true);
      })
      .catch(() => undefined);
    return () => {
      here = false;
    };
  }, []);
  if (!available) return null;
  return (
    <button className="text-button" onClick={onOpen} type="button">
      Report this reply
    </button>
  );
}

export function ReportReplyDialog({
  onClose,
  reply,
}: {
  readonly onClose: () => void;
  readonly reply: string;
}) {
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [includeReply, setIncludeReply] = useState(false);
  const [state, setState] = useState<"asking" | "sending" | "sent">("asking");
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const send = reportBridge()?.reportReply;
    if (!send) {
      setError("Reports aren't set up here.");
      setState("asking");
      return;
    }
    setState("sending");
    setError(null);
    try {
      await send({
        note,
        reason,
        ...(includeReply ? { reply } : {}),
      });
      setState("sent");
    } catch (cause) {
      setError(errorMessage(cause, "The report couldn't be sent."));
      setState("asking");
    }
  }

  if (state === "sent") {
    return (
      <Dialog ariaLabel="Report sent" className="page-dialog" onClose={onClose}>
        <header className="page-dialog__head">
          <h2>Report sent</h2>
        </header>
        <p role="status">Thank you. We read every report.</p>
        <div className="form__actions">
          <button className="primary-button" onClick={onClose} type="button">
            Done
          </button>
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog
      ariaLabel="Report this reply"
      className="page-dialog"
      onClose={onClose}
    >
      <header className="page-dialog__head">
        <h2>Report this reply</h2>
      </header>
      <form className="form" onSubmit={(event) => void submit(event)}>
        <p className="muted">This goes to the people who make Teyrin.</p>
        <label className="field">
          <span>What&apos;s wrong with it?</span>
          <select
            data-autofocus
            onChange={(event) => setReason(event.target.value)}
            value={reason}
          >
            <option disabled value="">
              Choose a reason
            </option>
            {REASONS.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Anything to add? (optional)</span>
          <textarea
            maxLength={MAX_NOTE_CHARS}
            onChange={(event) => setNote(event.target.value)}
            rows={3}
            value={note}
          />
        </label>
        <SettingRow
          detail="Sends the text of this one reply. Leave it off if it holds anything private."
          title="Include the reply"
        >
          <Switch
            checked={includeReply}
            label="Include the reply"
            onChange={setIncludeReply}
          />
        </SettingRow>
        {error ? (
          <div className="conn-alert conn-alert--danger" role="alert">
            {error}
          </div>
        ) : null}
        <div className="form__actions">
          <button className="secondary-button" onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="primary-button"
            disabled={!reason || state === "sending"}
            type="submit"
          >
            {state === "sending" ? "Sending…" : "Send report"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
