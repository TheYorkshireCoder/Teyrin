import "../styles/private-voice.css";
import "../styles/chat-compact.css";

import { Icon } from "../components";

export interface IncognitoBannerProps {
  readonly busy?: boolean;
  readonly hasPreviousDraft?: boolean;
  readonly localOnly: boolean;
  readonly onBringPreviousDraft?: () => void;
  readonly onClearAndExit: () => void;
  readonly onToggleLocalOnly: (localOnly: boolean) => void;
}

function IncognitoGlyph() {
  return (
    <svg
      aria-hidden="true"
      className="app-icon incognito-banner__glyph"
      fill="none"
      viewBox="0 0 24 24"
    >
      <path
        d="M12 3c-4.4 0-7.5 3.1-7.5 7.5V20l2.5-1.8 2.5 1.8 2.5-1.8 2.5 1.8 2.5-1.8 2.5 1.8v-9.5C19.5 6.1 16.4 3 12 3Z"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.7"
      />
      <circle cx="9.5" cy="10.5" fill="currentColor" r="1.2" />
      <circle cx="14.5" cy="10.5" fill="currentColor" r="1.2" />
    </svg>
  );
}

export function IncognitoBanner({
  busy = false,
  hasPreviousDraft = false,
  localOnly,
  onBringPreviousDraft,
  onClearAndExit,
  onToggleLocalOnly,
}: IncognitoBannerProps) {
  return (
    <div
      aria-label="Incognito chat notice"
      className="incognito-banner"
      data-local-only={localOnly ? "true" : "false"}
      role="region"
    >
      <div className="incognito-banner__lead">
        <span className="incognito-banner__badge">
          <IncognitoGlyph />
          <span>Incognito Chat</span>
        </span>
        <div className="incognito-banner__concepts">
          <span
            className="incognito-banner__concept"
            data-testid="incognito-retention-info"
          >
            <span className="incognito-banner__concept-label">
              Session retention:
            </span>
            <span>Not saved to history, search, or memory.</span>
          </span>
          <span
            className="incognito-banner__concept"
            data-testid="incognito-routing-info"
          >
            <span className="incognito-banner__concept-label">Routing:</span>
            <span>
              {localOnly
                ? "Local-only (prompts stay on this machine)"
                : "Selected model (cloud or local)"}
            </span>
          </span>
        </div>
      </div>

      <div className="incognito-banner__actions">
        {hasPreviousDraft && onBringPreviousDraft && (
          <button
            className="text-button incognito-banner__bring-draft"
            data-testid="incognito-bring-draft-btn"
            disabled={busy}
            onClick={onBringPreviousDraft}
            title="Copy your unsent draft from regular chat into this private session"
            type="button"
          >
            <span>Bring previous draft</span>
          </button>
        )}

        <button
          aria-pressed={localOnly}
          className="incognito-banner__toggle"
          data-active={localOnly ? "true" : "false"}
          disabled={busy}
          onClick={() => onToggleLocalOnly(!localOnly)}
          title={
            localOnly
              ? "Local-only routing enabled — prompts stay on this machine"
              : "Switch to local-only routing to keep prompts on this machine"
          }
          type="button"
        >
          <Icon name="shield" />
          <span>
            {localOnly ? "Local-only routing: On" : "Local-only routing"}
          </span>
        </button>

        <button
          className="secondary-button incognito-banner__exit"
          disabled={busy}
          onClick={onClearAndExit}
          type="button"
        >
          <Icon name="trash" />
          <span>Clear &amp; Exit</span>
        </button>
      </div>
    </div>
  );
}
