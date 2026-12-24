import { useEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";

import { Icon } from "../components";
import { defaultQuickCaptureLabel } from "../utils/platform-shortcuts";

export type QuickCaptureMode = "ask" | "memory";

export interface QuickCaptureSubmission {
  readonly mode: QuickCaptureMode;
  readonly text: string;
}

export interface QuickCaptureOverlayProps {
  readonly initialMode?: QuickCaptureMode;
  readonly onClose: () => void;
  readonly onResizeHeight?: (height: number) => void;
  readonly onSubmit: (payload: QuickCaptureSubmission) => Promise<void> | void;
  readonly shortcutLabel?: string;
}

const COMPACT_HEIGHT = 120;
const EXPANDED_HEIGHT = 240;

export function QuickCaptureOverlay({
  initialMode = "ask",
  onClose,
  onResizeHeight,
  onSubmit,
  shortcutLabel = defaultQuickCaptureLabel(),
}: QuickCaptureOverlayProps) {
  const [mode, setMode] = useState<QuickCaptureMode>(initialMode);
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const isExpanded = text.includes("\n") || text.length > 90 || error !== null;

  useEffect(() => {
    onResizeHeight?.(isExpanded ? EXPANDED_HEIGHT : COMPACT_HEIGHT);
  }, [isExpanded, onResizeHeight]);

  useEffect(() => {
    inputRef.current?.focus();
    const handleWindowFocus = () => {
      inputRef.current?.focus();
    };
    const handleGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      window.removeEventListener("focus", handleWindowFocus);
      window.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [onClose]);

  async function submitCapture() {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({ mode, text: trimmed });
      setText("");
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : "Could not send quick capture.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitCapture();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey) {
      event.preventDefault();
      setMode((current) => (current === "ask" ? "memory" : "ask"));
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submitCapture();
    }
  }

  return (
    <div
      aria-label="Teyrin Quick Capture"
      className="quick-capture"
      data-expanded={isExpanded ? "true" : "false"}
      role="dialog"
    >
      <form className="quick-capture__surface" onSubmit={handleFormSubmit}>
        <div className="quick-capture__row">
          <span
            aria-hidden="true"
            className="quick-capture__lead-icon"
            data-mode={mode}
          >
            <Icon name={mode === "ask" ? "spark" : "memory"} />
          </span>

          <textarea
            aria-label={
              mode === "ask"
                ? "Ask Teyrin anything"
                : "Save a quick memory note"
            }
            className="quick-capture__input"
            disabled={submitting}
            onChange={(event) => {
              setText(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={handleKeyDown}
            placeholder={
              mode === "ask"
                ? "Ask Teyrin anything…"
                : "Capture a quick memory or note…"
            }
            ref={inputRef}
            rows={isExpanded ? 4 : 1}
            value={text}
          />

          <button
            aria-label={mode === "ask" ? "Send to chat" : "Save memory"}
            className="quick-capture__send"
            disabled={submitting || !text.trim()}
            type="submit"
          >
            <Icon name="send" />
          </button>
        </div>

        {error && (
          <p className="quick-capture__error" role="alert">
            {error}
          </p>
        )}

        <footer className="quick-capture__footer">
          <div
            aria-label="Capture mode"
            className="quick-capture__modes"
            role="group"
          >
            <button
              aria-pressed={mode === "ask"}
              className="quick-capture__mode-btn"
              data-active={mode === "ask" ? "true" : undefined}
              onClick={() => {
                setMode("ask");
                inputRef.current?.focus();
              }}
              type="button"
            >
              <Icon name="spark" />
              <span>Ask Teyrin</span>
            </button>
            <button
              aria-pressed={mode === "memory"}
              className="quick-capture__mode-btn"
              data-active={mode === "memory" ? "true" : undefined}
              onClick={() => {
                setMode("memory");
                inputRef.current?.focus();
              }}
              type="button"
            >
              <Icon name="memory" />
              <span>Quick Memory</span>
            </button>
          </div>

          <div className="quick-capture__hints">
            <span className="quick-capture__hint">
              <kbd className="kbd-hint">Enter</kbd>
              <span>{mode === "ask" ? "Ask" : "Save"}</span>
            </span>
            <span className="quick-capture__hint">
              <kbd className="kbd-hint">Tab</kbd>
              <span>Switch</span>
            </span>
            <span className="quick-capture__hint">
              <kbd className="kbd-hint">Esc</kbd>
              <span>Close</span>
            </span>
            <span className="quick-capture__shortcut">{shortcutLabel}</span>
          </div>
        </footer>
      </form>
    </div>
  );
}
