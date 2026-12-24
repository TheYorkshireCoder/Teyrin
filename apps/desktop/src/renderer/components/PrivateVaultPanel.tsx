import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";

import "../styles/private-voice.css";

import { Icon } from "../components";
import { errorMessage, relativeTime } from "../types/app";
import { THIS_COMPUTER } from "../utils/platform-copy";

export interface PrivateVaultStatusView {
  readonly autoLockMinutes: number;
  readonly configured: boolean;
  readonly conversationCount?: number;
  readonly failedAttempts?: number;
  readonly lockedUntil?: string | null;
  readonly remainingLockoutSeconds?: number;
  readonly unlocked: boolean;
}

export interface PrivateVaultConversationSummary {
  readonly id: string;
  readonly messageCount?: number;
  readonly messages?: readonly unknown[];
  readonly title: string;
  readonly updatedAt: string;
}

interface DesktopPrivateVaultBridge {
  readonly changePin?: (
    currentPin: string,
    newPin: string,
  ) => Promise<PrivateVaultStatusView | void>;
  readonly deleteConversation?: (id: string) => Promise<unknown>;
  readonly getStatus?: () => Promise<PrivateVaultStatusView>;
  readonly listConversations?: () => Promise<
    readonly PrivateVaultConversationSummary[]
  >;
  readonly lock?: () => Promise<PrivateVaultStatusView | void>;
  readonly renameConversation?: (id: string, title: string) => Promise<unknown>;
  readonly resetVault?: (
    confirmText: string,
  ) => Promise<PrivateVaultStatusView | void>;
  readonly setAutoLockMinutes?: (
    minutes: number,
  ) => Promise<PrivateVaultStatusView | void>;
  readonly setupPin?: (pin: string) => Promise<PrivateVaultStatusView | void>;
  readonly unlock?: (pin: string) => Promise<PrivateVaultStatusView | void>;
}

export interface PrivateVaultPanelProps {
  readonly activeVaultChatId?: string | null;
  readonly onOpenVaultChat: (conversationId: string) => void;
  readonly onStartNewVaultChat: () => void;
}

const AUTO_LOCK_OPTIONS = [
  { label: "5 minutes", value: 5 },
  { label: "15 minutes", value: 15 },
  { label: "30 minutes", value: 30 },
  { label: "Manual only", value: 0 },
] as const;

const RESET_PHRASE = "RESET VAULT";

function getVaultBridge(): DesktopPrivateVaultBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const host = window as unknown as {
    readonly teyrin?: { readonly privateVault?: DesktopPrivateVaultBridge };
  };
  return host.teyrin?.privateVault;
}

function LockGlyph({ unlocked = false }: { readonly unlocked?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className="app-icon"
      fill="none"
      viewBox="0 0 24 24"
    >
      <rect
        height="11"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.7"
        width="14"
        x="5"
        y="11"
      />
      {unlocked ? (
        <path
          d="M8 11V7a4 4 0 0 1 7.4-2"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth="1.7"
        />
      ) : (
        <path
          d="M8 11V7a4 4 0 0 1 8 0v4"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth="1.7"
        />
      )}
    </svg>
  );
}

function autoLockLabel(minutes: number): string {
  if (minutes <= 0) return "Manual lock";
  return `Auto-lock ${minutes} min`;
}

function computeLockoutSeconds(status: PrivateVaultStatusView | null): number {
  if (!status) return 0;
  if (
    typeof status.remainingLockoutSeconds === "number" &&
    status.remainingLockoutSeconds > 0
  ) {
    return Math.ceil(status.remainingLockoutSeconds);
  }
  if (status.lockedUntil) {
    const ms = new Date(status.lockedUntil).getTime() - Date.now();
    if (Number.isFinite(ms) && ms > 0) {
      return Math.ceil(ms / 1000);
    }
  }
  return 0;
}

function formatCountdown(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins <= 0) return `${secs}s`;
  return `${mins}m ${secs.toString().padStart(2, "0")}s`;
}

function validatePinFormat(pin: string): string | null {
  const trimmed = pin.trim();
  if (trimmed.length < 4 || trimmed.length > 12) {
    return "PIN must be between 4 and 12 characters.";
  }
  return null;
}

export function PrivateVaultPanel({
  activeVaultChatId,
  onOpenVaultChat,
  onStartNewVaultChat,
}: PrivateVaultPanelProps) {
  const [status, setStatus] = useState<PrivateVaultStatusView | null>(null);
  const [conversations, setConversations] = useState<
    readonly PrivateVaultConversationSummary[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(null);

  // Setup state
  const [setupPinValue, setSetupPinValue] = useState("");
  const [setupConfirmValue, setSetupConfirmValue] = useState("");
  const [setupAutoLock, setSetupAutoLock] = useState<number>(15);
  const [showSetupPin, setShowSetupPin] = useState(false);

  // Unlock state
  const [unlockPinValue, setUnlockPinValue] = useState("");
  const [showUnlockPin, setShowUnlockPin] = useState(false);
  const [lockoutSeconds, setLockoutSeconds] = useState(0);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetConfirmValue, setResetConfirmValue] = useState("");

  // Unlocked management state
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [currentPinValue, setCurrentPinValue] = useState("");
  const [newPinValue, setNewPinValue] = useState("");
  const [confirmNewPinValue, setConfirmNewPinValue] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadVaultState = useCallback(async () => {
    const bridge = getVaultBridge();
    if (!bridge?.getStatus) {
      setStatus({
        autoLockMinutes: 15,
        configured: false,
        unlocked: false,
      });
      setConversations([]);
      setLoading(false);
      return;
    }

    try {
      const nextStatus = await bridge.getStatus();
      setStatus(nextStatus);
      setLockoutSeconds(computeLockoutSeconds(nextStatus));
      if (
        nextStatus.configured &&
        nextStatus.unlocked &&
        bridge.listConversations
      ) {
        const list = await bridge.listConversations();
        setConversations(list);
      } else {
        setConversations([]);
      }
    } catch (error) {
      setErrorText(errorMessage(error, "Could not load Private Vault status."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadVaultState();
  }, [loadVaultState]);

  useEffect(() => {
    if (lockoutSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setLockoutSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [lockoutSeconds]);

  async function handleSetupSubmit(event: FormEvent) {
    event.preventDefault();
    setErrorText(null);
    setNoticeText(null);

    const pinError = validatePinFormat(setupPinValue);
    if (pinError) {
      setErrorText(pinError);
      return;
    }
    if (setupPinValue.trim() !== setupConfirmValue.trim()) {
      setErrorText("The two PIN entries do not match.");
      return;
    }

    const bridge = getVaultBridge();
    if (!bridge?.setupPin) {
      setErrorText("Private Vault backend is not available yet.");
      return;
    }

    setBusy(true);
    try {
      await bridge.setupPin(setupPinValue.trim());
      if (bridge.setAutoLockMinutes) {
        await bridge.setAutoLockMinutes(setupAutoLock);
      }
      setSetupPinValue("");
      setSetupConfirmValue("");
      setNoticeText("Private Vault created and unlocked.");
      await loadVaultState();
    } catch (error) {
      setErrorText(errorMessage(error, "Could not set up Private Vault PIN."));
    } finally {
      setBusy(false);
    }
  }

  async function handleUnlockSubmit(event: FormEvent) {
    event.preventDefault();
    if (lockoutSeconds > 0) return;
    setErrorText(null);
    setNoticeText(null);

    const trimmed = unlockPinValue.trim();
    if (!trimmed) {
      setErrorText("Enter your Private Vault PIN.");
      return;
    }

    const bridge = getVaultBridge();
    if (!bridge?.unlock) {
      setErrorText("Private Vault backend is not available yet.");
      return;
    }

    setBusy(true);
    try {
      await bridge.unlock(trimmed);
      setUnlockPinValue("");
      setResetOpen(false);
      setResetConfirmValue("");
      await loadVaultState();
    } catch (error) {
      setUnlockPinValue("");
      setErrorText(errorMessage(error, "Incorrect PIN. Please try again."));
      await loadVaultState();
    } finally {
      setBusy(false);
    }
  }

  async function handleLockVault() {
    const bridge = getVaultBridge();
    if (!bridge?.lock) return;
    setBusy(true);
    setErrorText(null);
    setNoticeText(null);
    try {
      await bridge.lock();
      setSettingsOpen(false);
      setRenamingId(null);
      setConfirmDeleteId(null);
      await loadVaultState();
    } catch (error) {
      setErrorText(errorMessage(error, "Could not lock Private Vault."));
    } finally {
      setBusy(false);
    }
  }

  async function handleResetVault(event: FormEvent) {
    event.preventDefault();
    if (resetConfirmValue.trim() !== RESET_PHRASE) return;
    const bridge = getVaultBridge();
    if (!bridge?.resetVault) {
      setErrorText("Private Vault reset is not available yet.");
      return;
    }

    setBusy(true);
    setErrorText(null);
    setNoticeText(null);
    try {
      await bridge.resetVault(RESET_PHRASE);
      setResetConfirmValue("");
      setResetOpen(false);
      setUnlockPinValue("");
      setNoticeText("Private Vault has been reset. You can create a new PIN.");
      await loadVaultState();
    } catch (error) {
      setErrorText(errorMessage(error, "Could not reset Private Vault."));
    } finally {
      setBusy(false);
    }
  }

  async function handleChangePinSubmit(event: FormEvent) {
    event.preventDefault();
    setErrorText(null);
    setNoticeText(null);

    const pinError = validatePinFormat(newPinValue);
    if (pinError) {
      setErrorText(pinError);
      return;
    }
    if (newPinValue.trim() !== confirmNewPinValue.trim()) {
      setErrorText("New PIN and confirmation do not match.");
      return;
    }

    const bridge = getVaultBridge();
    if (!bridge?.changePin) return;

    setBusy(true);
    try {
      await bridge.changePin(currentPinValue.trim(), newPinValue.trim());
      setCurrentPinValue("");
      setNewPinValue("");
      setConfirmNewPinValue("");
      setNoticeText("Private Vault PIN updated.");
    } catch (error) {
      setErrorText(errorMessage(error, "Could not change Private Vault PIN."));
    } finally {
      setBusy(false);
    }
  }

  async function handleAutoLockChange(minutes: number) {
    const bridge = getVaultBridge();
    if (!bridge?.setAutoLockMinutes) return;
    setBusy(true);
    setErrorText(null);
    try {
      await bridge.setAutoLockMinutes(minutes);
      setStatus((prev) =>
        prev ? { ...prev, autoLockMinutes: minutes } : prev,
      );
      setNoticeText(`Auto-lock updated to ${autoLockLabel(minutes)}.`);
    } catch (error) {
      setErrorText(errorMessage(error, "Could not update auto-lock timer."));
    } finally {
      setBusy(false);
    }
  }

  async function handleCommitRename(id: string) {
    const title = renameDraft.trim();
    if (!title) {
      setRenamingId(null);
      return;
    }
    const bridge = getVaultBridge();
    if (!bridge?.renameConversation) {
      setRenamingId(null);
      return;
    }

    setBusy(true);
    setErrorText(null);
    try {
      await bridge.renameConversation(id, title);
      setRenamingId(null);
      await loadVaultState();
    } catch (error) {
      setErrorText(errorMessage(error, "Could not rename private chat."));
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDelete(id: string) {
    const bridge = getVaultBridge();
    if (!bridge?.deleteConversation) return;
    setBusy(true);
    setErrorText(null);
    try {
      await bridge.deleteConversation(id);
      setConfirmDeleteId(null);
      await loadVaultState();
    } catch (error) {
      setErrorText(errorMessage(error, "Could not delete private chat."));
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="page-scroll">
        <div className="page-container vault-panel">
          <div className="panel-card vault-card--centered">
            <p className="muted">Checking Private Vault status…</p>
          </div>
        </div>
      </div>
    );
  }

  const configured = Boolean(status?.configured);
  const unlocked = Boolean(status?.unlocked);

  // State 1: Unconfigured onboarding
  if (!configured) {
    return (
      <div className="page-scroll">
        <div className="page-container vault-panel">
          <section className="panel-card vault-card--centered">
            <div className="vault-hero">
              <span className="vault-hero__emblem">
                <LockGlyph />
              </span>
              <h1 className="vault-hero__title">Set up Private Vault</h1>
              <p className="vault-hero__desc">
                Keep sensitive conversations encrypted on {THIS_COMPUTER} behind
                your own PIN. Vault chats stay hidden from Recent Chats, Memory,
                Search, and Mobile Sync.
              </p>
            </div>

            {errorText && (
              <div className="vault-alert vault-alert--danger" role="alert">
                <Icon name="warning" />
                <span>{errorText}</span>
              </div>
            )}

            {noticeText && (
              <div className="vault-alert vault-alert--success" role="status">
                <Icon name="check" />
                <span>{noticeText}</span>
              </div>
            )}

            <form
              className="vault-form"
              onSubmit={(event) => void handleSetupSubmit(event)}
            >
              <label className="field">
                <span>Create PIN (4–12 characters)</span>
                <div className="vault-pin-input">
                  <input
                    autoComplete="new-password"
                    autoFocus
                    disabled={busy}
                    maxLength={12}
                    minLength={4}
                    onChange={(event) => setSetupPinValue(event.target.value)}
                    placeholder="Enter 4–12 character PIN"
                    type={showSetupPin ? "text" : "password"}
                    value={setupPinValue}
                  />
                  <button
                    aria-label={showSetupPin ? "Hide PIN" : "Show PIN"}
                    className="icon-button"
                    onClick={() => setShowSetupPin((prev) => !prev)}
                    type="button"
                  >
                    <Icon name="eye" />
                  </button>
                </div>
              </label>

              <label className="field">
                <span>Confirm PIN</span>
                <input
                  autoComplete="new-password"
                  disabled={busy}
                  maxLength={12}
                  minLength={4}
                  onChange={(event) => setSetupConfirmValue(event.target.value)}
                  placeholder="Re-enter your PIN"
                  type={showSetupPin ? "text" : "password"}
                  value={setupConfirmValue}
                />
              </label>

              <label className="field">
                <span>Auto-lock timer</span>
                <select
                  disabled={busy}
                  onChange={(event) =>
                    setSetupAutoLock(Number(event.target.value))
                  }
                  value={setupAutoLock}
                >
                  {AUTO_LOCK_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <button
                className="primary-button vault-form__submit"
                disabled={
                  busy || !setupPinValue.trim() || !setupConfirmValue.trim()
                }
                type="submit"
              >
                <Icon name="shield" />
                <span>{busy ? "Creating Vault…" : "Create Private Vault"}</span>
              </button>
            </form>
          </section>
        </div>
      </div>
    );
  }

  // State 2: Locked PIN gate
  if (!unlocked) {
    return (
      <div className="page-scroll">
        <div className="page-container vault-panel">
          <section className="panel-card vault-card--centered">
            <div className="vault-hero">
              <span className="vault-hero__emblem">
                <LockGlyph />
              </span>
              <h1 className="vault-hero__title">Private Vault is locked</h1>
              <p className="vault-hero__desc">
                Enter your PIN to access your encrypted private chats.
                {typeof status?.conversationCount === "number" &&
                status.conversationCount > 0
                  ? ` ${status.conversationCount} encrypted chat${status.conversationCount === 1 ? "" : "s"} stored.`
                  : ""}
              </p>
            </div>

            {errorText && (
              <div className="vault-alert vault-alert--danger" role="alert">
                <Icon name="warning" />
                <span>{errorText}</span>
              </div>
            )}

            {lockoutSeconds > 0 && (
              <div className="vault-alert vault-alert--warning" role="status">
                <Icon name="clock" />
                <span>
                  Too many wrong attempts. Try again in{" "}
                  <strong>{formatCountdown(lockoutSeconds)}</strong>.
                </span>
              </div>
            )}

            <form
              className="vault-form"
              onSubmit={(event) => void handleUnlockSubmit(event)}
            >
              <label className="field">
                <span>Vault PIN</span>
                <div className="vault-pin-input">
                  <input
                    autoComplete="current-password"
                    autoFocus
                    disabled={busy || lockoutSeconds > 0}
                    maxLength={12}
                    onChange={(event) => setUnlockPinValue(event.target.value)}
                    placeholder="Enter PIN and press Enter"
                    type={showUnlockPin ? "text" : "password"}
                    value={unlockPinValue}
                  />
                  <button
                    aria-label={showUnlockPin ? "Hide PIN" : "Show PIN"}
                    className="icon-button"
                    onClick={() => setShowUnlockPin((prev) => !prev)}
                    type="button"
                  >
                    <Icon name="eye" />
                  </button>
                </div>
              </label>

              <button
                className="primary-button vault-form__submit"
                disabled={busy || lockoutSeconds > 0 || !unlockPinValue.trim()}
                type="submit"
              >
                <LockGlyph unlocked />
                <span>{busy ? "Unlocking…" : "Unlock Vault"}</span>
              </button>
            </form>

            <div className="vault-reset">
              <button
                aria-expanded={resetOpen}
                className="text-button vault-reset__toggle"
                onClick={() => setResetOpen((prev) => !prev)}
                type="button"
              >
                <span>Forgot PIN? Reset Vault</span>
              </button>

              {resetOpen && (
                <form
                  className="vault-reset__box"
                  onSubmit={(event) => void handleResetVault(event)}
                >
                  <p className="vault-reset__warning">
                    Resetting permanently deletes every chat stored inside the
                    Private Vault and clears your PIN. Type{" "}
                    <code>{RESET_PHRASE}</code> to confirm.
                  </p>
                  <input
                    aria-label={`Type ${RESET_PHRASE} to confirm vault reset`}
                    className="vault-reset__input"
                    disabled={busy}
                    onChange={(event) =>
                      setResetConfirmValue(event.target.value)
                    }
                    placeholder={RESET_PHRASE}
                    type="text"
                    value={resetConfirmValue}
                  />
                  <button
                    className="secondary-button danger-button"
                    disabled={busy || resetConfirmValue.trim() !== RESET_PHRASE}
                    type="submit"
                  >
                    <Icon name="trash" />
                    <span>Reset Vault</span>
                  </button>
                </form>
              )}
            </div>
          </section>
        </div>
      </div>
    );
  }

  // State 3: Unlocked Private Vault
  return (
    <div className="page-scroll">
      <div className="page-container vault-panel">
        <header className="page-header vault-header">
          <div className="page-header__text">
            <div className="vault-header__title-row">
              <h1>Private Vault</h1>
              <span className="pill pill--success">
                <LockGlyph unlocked />
                <span>
                  Unlocked · {autoLockLabel(status?.autoLockMinutes ?? 15)}
                </span>
              </span>
            </div>
            <p>
              Encrypted on {THIS_COMPUTER}. Hidden from Recent Chats, Memory,
              Search, and Mobile Sync.
            </p>
          </div>

          <div className="vault-header__actions">
            <button
              className="primary-button"
              disabled={busy}
              onClick={onStartNewVaultChat}
              type="button"
            >
              <Icon name="plus" />
              <span>New Private Chat</span>
            </button>

            <button
              aria-expanded={settingsOpen}
              className="secondary-button"
              disabled={busy}
              onClick={() => setSettingsOpen((prev) => !prev)}
              type="button"
            >
              <Icon name="settings" />
              <span>Vault Settings</span>
            </button>

            <button
              className="secondary-button"
              disabled={busy}
              onClick={() => void handleLockVault()}
              type="button"
            >
              <LockGlyph />
              <span>Lock Vault</span>
            </button>
          </div>
        </header>

        {errorText && (
          <div className="vault-alert vault-alert--danger" role="alert">
            <Icon name="warning" />
            <span>{errorText}</span>
          </div>
        )}

        {noticeText && (
          <div className="vault-alert vault-alert--success" role="status">
            <Icon name="check" />
            <span>{noticeText}</span>
          </div>
        )}

        {settingsOpen && (
          <section
            aria-label="Private Vault settings"
            className="panel-card vault-settings"
          >
            <div className="panel-card__head">
              <h2>PIN &amp; Auto-Lock Settings</h2>
              <button
                aria-label="Close vault settings"
                className="icon-button"
                onClick={() => setSettingsOpen(false)}
                type="button"
              >
                <Icon name="close" />
              </button>
            </div>

            <div className="vault-settings__row">
              <label className="field">
                <span>Auto-lock after inactivity</span>
                <select
                  disabled={busy}
                  onChange={(event) =>
                    void handleAutoLockChange(Number(event.target.value))
                  }
                  value={status?.autoLockMinutes ?? 15}
                >
                  {AUTO_LOCK_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <form
              className="vault-change-pin"
              onSubmit={(event) => void handleChangePinSubmit(event)}
            >
              <div className="field-row">
                <label className="field">
                  <span>Current PIN</span>
                  <input
                    autoComplete="current-password"
                    disabled={busy}
                    maxLength={12}
                    onChange={(event) => setCurrentPinValue(event.target.value)}
                    placeholder="Current PIN"
                    type="password"
                    value={currentPinValue}
                  />
                </label>
                <label className="field">
                  <span>New PIN (4–12 chars)</span>
                  <input
                    autoComplete="new-password"
                    disabled={busy}
                    maxLength={12}
                    onChange={(event) => setNewPinValue(event.target.value)}
                    placeholder="New PIN"
                    type="password"
                    value={newPinValue}
                  />
                </label>
                <label className="field">
                  <span>Confirm New PIN</span>
                  <input
                    autoComplete="new-password"
                    disabled={busy}
                    maxLength={12}
                    onChange={(event) =>
                      setConfirmNewPinValue(event.target.value)
                    }
                    placeholder="Confirm new PIN"
                    type="password"
                    value={confirmNewPinValue}
                  />
                </label>
              </div>
              <div className="vault-change-pin__actions">
                <button
                  className="secondary-button"
                  disabled={
                    busy ||
                    !currentPinValue.trim() ||
                    !newPinValue.trim() ||
                    !confirmNewPinValue.trim()
                  }
                  type="submit"
                >
                  <span>Update PIN</span>
                </button>
              </div>
            </form>
          </section>
        )}

        <section
          aria-label="Encrypted private chats"
          className="panel-card vault-list-card"
        >
          <div className="panel-card__head">
            <h2>Encrypted Chats ({conversations.length})</h2>
          </div>

          {conversations.length === 0 ? (
            <div className="vault-empty">
              <p>No private vault chats yet.</p>
              <button
                className="primary-button"
                disabled={busy}
                onClick={onStartNewVaultChat}
                type="button"
              >
                <Icon name="plus" />
                <span>Start your first private chat</span>
              </button>
            </div>
          ) : (
            <ul className="item-list vault-chat-list">
              {conversations.map((conversation) => {
                const isActive = conversation.id === activeVaultChatId;
                const isRenaming = renamingId === conversation.id;
                const isConfirmingDelete = confirmDeleteId === conversation.id;
                const msgCount =
                  conversation.messageCount ??
                  conversation.messages?.length ??
                  0;

                return (
                  <li
                    className={
                      isActive
                        ? "item-row vault-chat-row vault-chat-row--active"
                        : "item-row vault-chat-row"
                    }
                    key={conversation.id}
                  >
                    {isRenaming ? (
                      <form
                        className="vault-rename-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void handleCommitRename(conversation.id);
                        }}
                      >
                        <input
                          aria-label="Rename private chat"
                          autoFocus
                          className="vault-rename-form__input"
                          disabled={busy}
                          onChange={(event) =>
                            setRenameDraft(event.target.value)
                          }
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              setRenamingId(null);
                            }
                          }}
                          type="text"
                          value={renameDraft}
                        />
                        <button
                          className="primary-button vault-btn-sm"
                          disabled={busy || !renameDraft.trim()}
                          type="submit"
                        >
                          Save
                        </button>
                        <button
                          className="text-button"
                          onClick={() => setRenamingId(null)}
                          type="button"
                        >
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <>
                        <button
                          className="vault-chat-row__open"
                          onClick={() => onOpenVaultChat(conversation.id)}
                          type="button"
                        >
                          <span className="vault-chat-row__title">
                            {conversation.title || "Untitled private chat"}
                          </span>
                          <span className="vault-chat-row__meta">
                            {msgCount > 0
                              ? `${msgCount} message${msgCount === 1 ? "" : "s"}`
                              : "Empty"}
                            {conversation.updatedAt
                              ? ` · ${relativeTime(conversation.updatedAt)}`
                              : ""}
                          </span>
                        </button>

                        <div className="item-row__actions">
                          {isConfirmingDelete ? (
                            <>
                              <button
                                className="secondary-button danger-button vault-btn-sm"
                                disabled={busy}
                                onClick={() =>
                                  void handleConfirmDelete(conversation.id)
                                }
                                type="button"
                              >
                                Confirm delete
                              </button>
                              <button
                                className="text-button"
                                onClick={() => setConfirmDeleteId(null)}
                                type="button"
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                aria-label={`Rename ${conversation.title || "private chat"}`}
                                className="icon-button"
                                disabled={busy}
                                onClick={() => {
                                  setConfirmDeleteId(null);
                                  setRenamingId(conversation.id);
                                  setRenameDraft(conversation.title || "");
                                }}
                                title="Rename"
                                type="button"
                              >
                                <Icon name="edit" />
                              </button>
                              <button
                                aria-label={`Delete ${conversation.title || "private chat"}`}
                                className="icon-button danger-button"
                                disabled={busy}
                                onClick={() => {
                                  setRenamingId(null);
                                  setConfirmDeleteId(conversation.id);
                                }}
                                title="Delete"
                                type="button"
                              >
                                <Icon name="trash" />
                              </button>
                            </>
                          )}
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
