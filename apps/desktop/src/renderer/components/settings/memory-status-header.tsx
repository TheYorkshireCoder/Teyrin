import { Menu } from "../Menu";
import { Switch } from "../Switch";
import { SettingRow } from "./SettingRow";
import { useState } from "react";

import { Icon } from "../../components";

export interface MemoryStatusHeaderProps {
  readonly busy: boolean;
  readonly conflictCount: number;
  readonly fallbackProfileLines: readonly string[];
  readonly hasApi: boolean;
  readonly hasOwnerProfile: boolean;
  readonly onOpenBackupTab?: () => void;
  readonly onOpenExport: () => void;
  readonly onOpenImport: () => void;
  readonly onToggleAutomatic: (next: "off" | "on") => void;
  readonly onToggleCrossProjectRecall: (enabled: boolean) => void;
  readonly ownerProfileSummary?: string;
  readonly state: FounderMemoryStateView | null;
}

export function MemoryStatusHeader({
  busy,
  conflictCount,
  fallbackProfileLines,
  hasApi,
  hasOwnerProfile,
  onOpenBackupTab,
  onOpenExport,
  onOpenImport,
  onToggleAutomatic,
  onToggleCrossProjectRecall,
  ownerProfileSummary,
  state,
}: MemoryStatusHeaderProps) {
  const [profileOpen, setProfileOpen] = useState(false);

  return (
    <>
      <section
        aria-labelledby="memory-heading"
        className="state-card memory-status-card"
      >
        <SettingRow
          detail="Teyrin keeps useful facts and preferences from your chats. Change or forget any of them below."
          heading
          id="memory-heading"
          title="Remember things about me"
        >
          <Switch
            checked={state?.automaticMemoryPreference === "on"}
            disabled={busy || !state}
            label="Remember things about me"
            onChange={(on) => onToggleAutomatic(on ? "on" : "off")}
          />
        </SettingRow>
        <SettingRow
          detail="Teyrin can look back at chats in your other projects too. Private ones stay out."
          title="Use past chats from every project"
        >
          <Switch
            checked={Boolean(state?.crossProjectRecall)}
            disabled={busy || !hasApi}
            label="Use past chats from every project"
            onChange={onToggleCrossProjectRecall}
          />
        </SettingRow>
        <SettingRow
          detail="Bring in what ChatGPT, Claude or Gemini knows about you, or save a copy of what Teyrin knows."
          title="Move memories"
        >
          <button
            aria-label="Import memories from another AI"
            className="secondary-button"
            disabled={busy || !hasApi}
            onClick={onOpenImport}
            type="button"
          >
            Import
          </button>
          <Menu
            items={[
              {
                disabled: busy || !hasApi,
                icon: "file",
                label: "Save a copy",
                onSelect: onOpenExport,
              },
              ...(onOpenBackupTab
                ? [
                    {
                      disabled: busy,
                      icon: "message" as const,
                      label: "Import past chats",
                      onSelect: onOpenBackupTab,
                    },
                  ]
                : []),
            ]}
            label="More ways to move memories"
          />
        </SettingRow>
        <button
          aria-expanded={profileOpen}
          className="setting-row setting-row--button"
          onClick={() => setProfileOpen((prev) => !prev)}
          type="button"
        >
          <span className="setting-row__text">
            <strong>What every chat starts with</strong>
            <span>
              {conflictCount > 0
                ? `${conflictCount} ${conflictCount === 1 ? "thing does" : "things do"} not agree. Sort them out below.`
                : "Your pinned and most important facts."}
            </span>
          </span>
          <Icon
            className={
              profileOpen
                ? "memory-chevron memory-chevron--open"
                : "memory-chevron"
            }
            name="chevron"
          />
        </button>
        {profileOpen && (
          <div className="memory-profile-card__body">
            {ownerProfileSummary ? (
              <pre className="memory-profile-card__summary">
                {ownerProfileSummary}
              </pre>
            ) : hasOwnerProfile ? (
              <ul className="memory-profile-card__list">
                {fallbackProfileLines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : (
              <p className="muted">
                Nothing yet. Pin a memory below to have it in every chat.
              </p>
            )}
          </div>
        )}
      </section>
    </>
  );
}
