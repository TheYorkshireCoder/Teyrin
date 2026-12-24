import { useEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";

import {
  BYOM_PROVIDER_LIST,
  isByomProvider,
  maskKey,
  providerInfo,
  validateByomSettings,
} from "../byom-client.js";
import type {
  ByomKeyStore,
  ByomProviderId,
  ByomRoute,
  ByomSettings,
} from "../byom-client.js";

export const BYOM_DRAWER_TITLE_ID = "byom-drawer-title";

export interface FocusableLike {
  focus(): void;
}

export interface ModalKeyEventLike {
  readonly key: string;
  readonly shiftKey: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface RouteExplanation {
  readonly summary: string;
  readonly handling: string;
  readonly retention: string;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

const SESSION_RETENTION_NOTICE =
  "Stored only in this browser session and cleared when you close this tab. Never saved by the host PC or written to relay storage.";

/**
 * Plain-English description of who handles a BYOM request in transit vs. where
 * the key is stored, tailored to the chosen provider and transport.
 */
export function describeByomRoute(
  provider: ByomProviderId,
  route: ByomRoute,
  hasRelay = true,
): RouteExplanation {
  const info = providerInfo(provider);
  if (route === "direct") {
    return {
      summary: `Direct: browser -> ${info.label}`,
      handling: `Requests go straight from your browser to ${info.label}. Neither the host PC nor the relay sees your key or prompt. If ${info.label} blocks browser requests (CORS), the request fails and your key is not sent to the relay.`,
      retention: SESSION_RETENTION_NOTICE,
    };
  }
  if (route === "relay") {
    return {
      summary: hasRelay
        ? `Relay pass-through: browser -> room relay -> ${info.label}`
        : `Relay pass-through: no relay in this room`,
      handling: hasRelay
        ? `Requests go from your browser through the room's relay to ${info.label}. The relay forwards your key in transit without storing or retaining it; the host PC never receives it.`
        : `This PC-hosted room has no relay. Switch to Direct and pick a provider that allows direct browser requests (OpenRouter or Google Gemini).`,
      retention: SESSION_RETENTION_NOTICE,
    };
  }
  if (info.directByDefault) {
    return {
      summary: hasRelay
        ? `Automatic: browser -> ${info.label} (relay fallback if blocked)`
        : `Automatic: browser -> ${info.label} (no relay fallback)`,
      handling: hasRelay
        ? `Your browser sends requests straight to ${info.label} first. If ${info.label} blocks browser requests (CORS), it falls back to the room's relay, which forwards your key to ${info.label} in transit without storing or retaining it. The host PC never receives your key.`
        : `Your browser sends requests straight to ${info.label}. This PC-hosted room has no relay fallback, so if ${info.label} blocks browser requests (CORS), the request fails without sending your key elsewhere.`,
      retention: SESSION_RETENTION_NOTICE,
    };
  }
  return {
    summary: hasRelay
      ? `Automatic: browser -> room relay -> ${info.label}`
      : `Automatic: requires a relay (none in this room)`,
    handling: hasRelay
      ? `Because ${info.label} blocks direct browser requests (CORS), Automatic sends requests from your browser through the room's relay to ${info.label}. The relay forwards your key in transit without storing or retaining it; the host PC never receives it.`
      : `${info.label} blocks direct browser requests (CORS) and this PC-hosted room has no relay. Pick OpenRouter or Google Gemini to connect directly from your browser.`,
    retention: SESSION_RETENTION_NOTICE,
  };
}

/**
 * Keyboard containment for a modal dialog: Escape closes the dialog and
 * Tab / Shift+Tab cycle strictly within the dialog's focusable elements.
 */
export function handleModalKeyDown(
  event: ModalKeyEventLike,
  focusables: readonly FocusableLike[],
  activeElement: FocusableLike | null,
  onClose: () => void,
): boolean {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    onClose();
    return true;
  }
  if (event.key !== "Tab") return false;
  if (focusables.length === 0) {
    event.preventDefault();
    return true;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const index = activeElement ? focusables.indexOf(activeElement) : -1;
  if (event.shiftKey) {
    if (index <= 0) {
      event.preventDefault();
      last?.focus();
      return true;
    }
    return false;
  }
  if (index === -1 || index === focusables.length - 1) {
    event.preventDefault();
    first?.focus();
    return true;
  }
  return false;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(
    (element) =>
      !element.hidden &&
      element.getAttribute("aria-hidden") !== "true" &&
      element.closest("[hidden], [inert]") === null,
  );
}

interface ByomDrawerProps {
  readonly open: boolean;
  readonly store: ByomKeyStore;
  readonly hasRelay?: boolean;
  readonly returnFocusTo?: RefObject<HTMLElement | null>;
  readonly onClose: () => void;
  /** Called after settings change so the app can re-read the store. */
  readonly onChange: (settings: ByomSettings) => void;
}

export function ByomDrawer({
  open,
  store,
  hasRelay = true,
  returnFocusTo,
  onClose,
  onChange,
}: ByomDrawerProps) {
  const saved = store.load();
  const [provider, setProvider] = useState(saved.provider);
  const [model, setModel] = useState(saved.model);
  const [route, setRoute] = useState<ByomRoute>(saved.route);
  const [keyInput, setKeyInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const drawerRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      const active =
        typeof document !== "undefined" &&
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      previousFocusRef.current = active;
      const fresh = store.load();
      setProvider(fresh.provider);
      setModel(fresh.model);
      setRoute(fresh.route);
      setKeyInput("");
      setError(null);
      setMessage(null);
      headingRef.current?.focus();
      return;
    }
    if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const target =
        previousFocusRef.current && previousFocusRef.current.isConnected
          ? previousFocusRef.current
          : (returnFocusTo?.current ?? null);
      previousFocusRef.current = null;
      target?.focus();
    }
  }, [open, store, returnFocusTo]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const container = drawerRef.current;
      if (!container) return;
      const focusables = getFocusableElements(container);
      const active =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      handleModalKeyDown(event, focusables, active, onClose);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const current = store.load();
  const routeInfo = describeByomRoute(provider, route, hasRelay);

  const save = (event: FormEvent) => {
    event.preventDefault();
    const next: ByomSettings = {
      provider,
      model: model.trim(),
      route,
      apiKey: keyInput.trim() === "" ? current.apiKey : keyInput.trim(),
    };
    const problem = validateByomSettings(next);
    if (problem) {
      setError(problem);
      setMessage(null);
      return;
    }
    store.save(next);
    setKeyInput("");
    setError(null);
    setMessage("Saved for this browser session only.");
    onChange(next);
  };

  const clearKey = () => {
    store.clearKey();
    setKeyInput("");
    setError(null);
    setMessage("Key cleared from this browser session.");
    onChange(store.load());
    headingRef.current?.focus();
  };

  return (
    <div className="drawer-layer">
      <div className="drawer-backdrop" aria-hidden="true" onClick={onClose} />
      <aside
        ref={drawerRef}
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={BYOM_DRAWER_TITLE_ID}
      >
        <header className="drawer__head">
          <h2 id={BYOM_DRAWER_TITLE_ID} ref={headingRef} tabIndex={-1}>
            Your model
          </h2>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Close
          </button>
        </header>
        <p className="notice" role="note">
          Optional for ordinary room chat — you can read and post messages
          without adding a key. Any key you add stays only in this browser
          session and is cleared when this tab closes.
        </p>
        <form className="drawer__form" onSubmit={save} autoComplete="off">
          <label className="field">
            <span>Provider</span>
            <select
              value={provider}
              onChange={(event) => {
                const value = event.target.value;
                if (!isByomProvider(value)) return;
                setProvider(value);
                setModel(providerInfo(value).defaultModel);
              }}
            >
              {BYOM_PROVIDER_LIST.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Model id</span>
            <input
              value={model}
              onChange={(event) => setModel(event.target.value)}
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>
              API key <em className="muted">(optional)</em>{" "}
              {current.apiKey !== "" ? (
                <em className="muted">· saved {maskKey(current.apiKey)}</em>
              ) : null}
            </span>
            <input
              type="password"
              value={keyInput}
              onChange={(event) => setKeyInput(event.target.value)}
              placeholder={
                current.apiKey !== ""
                  ? "Enter a new key to replace it"
                  : "Optional: paste your key"
              }
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="field">
            <label className="field" htmlFor="byom-route-select">
              <span>How requests are sent</span>
              <select
                id="byom-route-select"
                value={route}
                onChange={(event) => setRoute(event.target.value as ByomRoute)}
              >
                <option value="auto">
                  Automatic (direct when the provider allows it, otherwise via
                  the relay)
                </option>
                <option value="direct">
                  Direct from this browser only (never uses the relay)
                </option>
                <option value="relay">Via relay (pass-through)</option>
              </select>
            </label>
            <div className="route-notice" role="note" aria-live="polite">
              <strong className="route-notice__title">
                {routeInfo.summary}
              </strong>
              <p>
                <strong>Who handles requests:</strong> {routeInfo.handling}
              </p>
              <p>
                <strong>Where your key is stored:</strong> {routeInfo.retention}
              </p>
            </div>
          </div>
          {error ? (
            <p className="banner banner--danger" role="alert">
              {error}
            </p>
          ) : null}
          {message ? (
            <p className="banner banner--success" role="status">
              {message}
            </p>
          ) : null}
          <div className="row">
            <button type="submit" className="btn btn--primary">
              Save
            </button>
            <button
              type="button"
              className="btn"
              onClick={clearKey}
              disabled={current.apiKey === ""}
            >
              Clear key
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
