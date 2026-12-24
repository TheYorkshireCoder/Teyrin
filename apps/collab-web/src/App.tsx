import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { FormEvent, RefObject } from "react";
import type { CollabAuthorV1 } from "@teyrin/collab-protocol";

import {
  ByomKeyStore,
  buildRoomPrompt,
  modelLabelFor,
  streamChat,
} from "./byom-client.js";
import type { ByomSettings } from "./byom-client.js";
import {
  CollabConnection,
  SessionRevokedError,
  SessionStore,
  applySnapshot,
  buildCommandProposal,
  canPost,
  cleanDisplayName,
  computeStatusPill,
  emptyRoomState,
  joinInvite,
  newMessagePayload,
  normalizeEndpoint,
  openRuns,
  parseInviteInput,
  postRoomEvent,
  sessionTransport,
  probeLiveBridge,
  reduceEvent,
  roleLabel,
  stripInviteParams,
} from "./collab-client.js";
import type {
  GuestSession,
  LinkState,
  RoomSnapshotV1,
  RoomState,
  SharedMessage,
} from "./collab-client.js";
import { ByomDrawer } from "./components/ByomDrawer.js";
import { LiveCodePanel } from "./components/LiveCodePanel.js";

type RoomAction =
  | { type: "snapshot"; snapshot: RoomSnapshotV1 }
  | { type: "event"; event: Parameters<typeof reduceEvent>[1] }
  | { type: "reset" };

function roomReducer(state: RoomState, action: RoomAction): RoomState {
  switch (action.type) {
    case "snapshot":
      return applySnapshot(state, action.snapshot);
    case "event":
      return reduceEvent(state, action.event);
    case "reset":
      return emptyRoomState();
  }
}

type Phase =
  | { kind: "connect" }
  | { kind: "active"; session: GuestSession }
  | { kind: "ended"; title: string; detail: string };

type Tab = "chat" | "files" | "live";
type Theme = "light" | "dark";

function safeSessionStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function initialTheme(): Theme {
  if (typeof window === "undefined") return "light";
  try {
    const stored = window.localStorage.getItem("teyrin.collab.theme");
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // fall through
  }
  return typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function AuthorBadge({
  author,
  selfId,
}: {
  readonly author: CollabAuthorV1;
  readonly selfId: string;
}) {
  return (
    <span className="badges">
      <span className="author">{author.displayName}</span>
      <span
        className={`badge ${author.kind === "owner" ? "badge--owner" : "badge--collab"}`}
      >
        {author.kind === "owner" ? "Owner" : "Collaborator"}
      </span>
      {author.id === selfId ? <span className="badge">You</span> : null}
      {author.modelLabel ? (
        <span className="badge badge--model" title="Answering model">
          {author.modelLabel}
        </span>
      ) : null}
      {author.costUsd !== undefined ? (
        <span className="badge">${author.costUsd.toFixed(4)}</span>
      ) : null}
    </span>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * True only when the pasted invite parses as a bare token (or query) with no
 * relay or host endpoint embedded, meaning a relay URL is required to join.
 */
export function inviteNeedsRelayAddress(inviteInput: string): boolean {
  if (inviteInput.trim() === "") return false;
  try {
    const parsed = parseInviteInput(inviteInput);
    return Boolean(parsed.token && !parsed.relay && !parsed.host);
  } catch {
    return false;
  }
}

/** True when the pasted invite already includes a relay or host endpoint. */
export function inviteHasEndpoint(inviteInput: string): boolean {
  if (inviteInput.trim() === "") return false;
  try {
    const parsed = parseInviteInput(inviteInput);
    return Boolean(parsed.relay || parsed.host);
  } catch {
    return false;
  }
}

export interface ConnectScreenProps {
  readonly initialInvite: string;
  readonly initialName: string;
  readonly onJoin: (input: {
    invite: string;
    relay: string;
    name: string;
  }) => Promise<void>;
}

export function ConnectScreen({
  initialInvite,
  initialName,
  onJoin,
}: ConnectScreenProps) {
  const [invite, setInvite] = useState(initialInvite);
  const [relay, setRelay] = useState("");
  const [showCustomRelay, setShowCustomRelay] = useState(false);
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsRelay = inviteNeedsRelayAddress(invite);
  const hasEndpoint = inviteHasEndpoint(invite);
  const relayVisible = needsRelay || showCustomRelay || relay.trim() !== "";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onJoin({ invite, relay: relayVisible ? relay : "", name });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not join.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="connect">
      <form
        className="card connect__card"
        onSubmit={(event) => void submit(event)}
      >
        <h1>Join a shared Teyrin project</h1>
        <p className="muted">
          Paste the invite link you were sent, or a bare invite token. Your own
          AI model key is optional and stays in this browser session.
        </p>
        <label className="field">
          <span>Invite link or token</span>
          <input
            value={invite}
            onChange={(event) => setInvite(event.target.value)}
            placeholder="Paste invite link or token"
            spellCheck={false}
            autoComplete="off"
            required
          />
        </label>
        {relayVisible ? (
          <div className="field">
            <div className="field__label-row">
              <label htmlFor="connect-relay-url">Relay address</label>
              {!needsRelay ? (
                <button
                  type="button"
                  className="btn btn--ghost btn--compact"
                  aria-expanded={true}
                  onClick={() => {
                    setRelay("");
                    setShowCustomRelay(false);
                  }}
                >
                  Hide
                </button>
              ) : null}
            </div>
            <input
              id="connect-relay-url"
              value={relay}
              onChange={(event) => setRelay(event.target.value)}
              placeholder="https://relay.example.com"
              spellCheck={false}
              required={needsRelay}
            />
            {needsRelay ? (
              <small className="field__hint">
                This bare token does not include a server address. Enter the
                relay URL from the person who invited you.
              </small>
            ) : null}
          </div>
        ) : !hasEndpoint ? (
          <button
            type="button"
            className="btn btn--ghost btn--compact connect__disclosure"
            aria-expanded={false}
            onClick={() => setShowCustomRelay(true)}
          >
            Need to enter a custom relay URL?
          </button>
        ) : null}
        <label className="field">
          <span>Your display name</span>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={80}
            required
          />
        </label>
        {error ? (
          <p className="banner banner--danger" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {busy ? "Joining…" : "Join project"}
        </button>
      </form>
    </main>
  );
}

export interface RoomViewProps {
  readonly session: GuestSession;
  readonly room: RoomState;
  readonly link: LinkState;
  readonly pill: ReturnType<typeof computeStatusPill>;
  readonly tab: Tab;
  readonly theme: Theme;
  readonly byom: ByomSettings;
  readonly byomStore: ByomKeyStore;
  readonly drawerOpen: boolean;
  readonly draft: string;
  readonly streaming: string | null;
  readonly notice: string | null;
  readonly stoppable: boolean;
  readonly scrollRef?: RefObject<HTMLDivElement | null>;
  readonly onTabChange: (tab: Tab) => void;
  readonly onToggleTheme: () => void;
  readonly onOpenDrawer: () => void;
  readonly onCloseDrawer: () => void;
  readonly onByomChange: (settings: ByomSettings) => void;
  readonly onDraftChange: (value: string) => void;
  readonly onSend: (askModel: boolean) => void;
  readonly onStop: () => void;
  readonly onLeave: () => void;
  readonly onDismissNotice: () => void;
  readonly onPropose: (command: string) => Promise<void>;
}

export function RoomView({
  session,
  room,
  link,
  pill,
  tab,
  theme,
  byom,
  byomStore,
  drawerOpen,
  draft,
  streaming,
  notice,
  stoppable,
  scrollRef,
  onTabChange,
  onToggleTheme,
  onOpenDrawer,
  onCloseDrawer,
  onByomChange,
  onDraftChange,
  onSend,
  onStop,
  onLeave,
  onDismissNotice,
  onPropose,
}: RoomViewProps) {
  const myModelButtonRef = useRef<HTMLButtonElement | null>(null);
  const role = session.member.role;
  const writable = canPost(role);
  const hasKey = byom.apiKey !== "";
  const generating = streaming !== null;

  return (
    <>
      <div
        className="shell"
        inert={drawerOpen}
        aria-hidden={drawerOpen || undefined}
      >
        <header className="topbar">
          <div className="topbar__lead">
            <div className="topbar__title">
              <h1>{room.room?.name ?? "Shared project"}</h1>
              <span className="muted topbar__meta">
                {session.member.displayName} · {roleLabel(role)}
              </span>
            </div>
            <div className="topbar__status">
              <span
                className={`pill pill--${pill.tone}`}
                title={pill.detail}
                role="status"
              >
                {pill.label}
              </span>
              {link === "reconnecting" ? (
                <span className="pill pill--warning">Reconnecting…</span>
              ) : null}
            </div>
          </div>
          <div className="topbar__actions">
            {stoppable ? (
              <button
                type="button"
                className="btn btn--stop btn--compact"
                onClick={onStop}
                title="Stop the running model reply or host run (Esc)"
              >
                Stop
              </button>
            ) : null}
            <button
              ref={myModelButtonRef}
              type="button"
              className="btn btn--compact"
              aria-haspopup="dialog"
              aria-expanded={drawerOpen}
              onClick={onOpenDrawer}
              title={
                hasKey
                  ? "Model settings (key saved for this session)"
                  : "Optional: configure your own model for this session"
              }
            >
              My model
            </button>
            <div className="topbar__secondary">
              <button
                type="button"
                className="btn btn--ghost btn--compact"
                onClick={onToggleTheme}
                aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
              >
                {theme === "dark" ? "Light" : "Dark"}
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--compact"
                onClick={onLeave}
              >
                Leave
              </button>
            </div>
          </div>
        </header>

        <nav className="tabs" role="tablist">
          {(
            [
              ["chat", "Shared chat"],
              ["files", "Files & Artifacts"],
              ["live", "Live Code Diff & Terminal"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              role="tab"
              type="button"
              aria-selected={tab === id}
              className={`tab${tab === id ? " tab--active" : ""}`}
              onClick={() => onTabChange(id)}
            >
              {label}
            </button>
          ))}
        </nav>

        <p className="muted pill-detail">{pill.detail}</p>
        {notice ? (
          <p className="banner banner--danger" role="alert">
            {notice}{" "}
            <button
              type="button"
              className="btn btn--ghost btn--compact"
              onClick={onDismissNotice}
            >
              Dismiss
            </button>
          </p>
        ) : null}

        <main className="content">
          {tab === "chat" ? (
            <section className="chat" aria-label="Shared chat">
              <div className="chat__scroll" ref={scrollRef}>
                {room.messages.length === 0 ? (
                  <p className="muted">No messages yet.</p>
                ) : null}
                {room.messages.map((message) => (
                  <article key={message.id} className="message">
                    <AuthorBadge
                      author={message.author}
                      selfId={session.member.id}
                    />
                    <p className="message__text">{message.text}</p>
                  </article>
                ))}
                {streaming !== null ? (
                  <article
                    className="message message--draft"
                    aria-live="polite"
                  >
                    <span className="badge badge--model">
                      {modelLabelFor(byom)} · replying (only you see this until
                      it finishes)
                    </span>
                    <p className="message__text">{streaming || "…"}</p>
                  </article>
                ) : null}
              </div>
              <form
                className="composer"
                onSubmit={(event) => {
                  event.preventDefault();
                  onSend(false);
                }}
              >
                {!writable ? (
                  <p className="muted" role="note">
                    You have view-only access. You can read this room but not
                    post.
                  </p>
                ) : null}
                <textarea
                  value={draft}
                  onChange={(event) => onDraftChange(event.target.value)}
                  placeholder={
                    writable ? "Message the room…" : "Viewers cannot post"
                  }
                  disabled={!writable}
                  rows={3}
                  aria-label="Message"
                />
                <div className="row">
                  <button
                    type="submit"
                    className="btn btn--primary"
                    disabled={!writable || draft.trim() === ""}
                  >
                    Send
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!writable || draft.trim() === "" || generating}
                    onClick={() => (hasKey ? onSend(true) : onOpenDrawer())}
                    title={
                      hasKey
                        ? "Post this message and let your own model answer"
                        : "Add your own API key first (optional)"
                    }
                  >
                    Send &amp; ask my model
                  </button>
                </div>
              </form>
            </section>
          ) : null}

          {tab === "files" ? (
            <section className="files" aria-label="Files and artifacts">
              <div className="card">
                <h3>Files</h3>
                {room.files.length === 0 ? (
                  <p className="muted empty-state">
                    No files have been shared yet. The host shares project files
                    from Teyrin into this room for participants to view.
                  </p>
                ) : (
                  <ul className="list">
                    {room.files.map((file) => (
                      <li key={file.fileId}>
                        <div className="row">
                          <strong className="mono">{file.path}</strong>
                          <span className="muted">
                            {file.mediaType} · {formatBytes(file.sizeBytes)} ·
                            shared by {file.author.displayName}
                          </span>
                        </div>
                        {file.text !== undefined ? (
                          <pre className="code">{file.text}</pre>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="card">
                <h3>Artifacts</h3>
                {room.artifacts.length === 0 ? (
                  <p className="muted empty-state">
                    No artifacts have been shared yet. The host shares
                    documents, plans, and other artifacts from Teyrin into this
                    room for participants to view.
                  </p>
                ) : (
                  <ul className="list">
                    {room.artifacts.map((artifact) => (
                      <li key={artifact.artifactId}>
                        <div className="row">
                          <strong>{artifact.title}</strong>
                          <span className="badge">{artifact.kind}</span>
                          <span className="muted">
                            by {artifact.author.displayName}
                          </span>
                        </div>
                        <pre className="code">{artifact.content}</pre>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          ) : null}

          {tab === "live" ? (
            <LiveCodePanel
              state={room}
              canWrite={writable}
              hostLive={pill.label === "PC Live Online"}
              onPropose={onPropose}
            />
          ) : null}
        </main>
      </div>

      <ByomDrawer
        open={drawerOpen}
        store={byomStore}
        hasRelay={Boolean(session.relay)}
        returnFocusTo={myModelButtonRef}
        onClose={onCloseDrawer}
        onChange={onByomChange}
      />
    </>
  );
}

export function App() {
  const sessionStore = useMemo(
    () => new SessionStore(safeSessionStorage()),
    [],
  );
  const byomStore = useMemo(() => new ByomKeyStore(safeSessionStorage()), []);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [phase, setPhase] = useState<Phase>(() => {
    const stored = sessionStore.load();
    return stored ? { kind: "active", session: stored } : { kind: "connect" };
  });
  const [room, dispatch] = useReducer(roomReducer, undefined, emptyRoomState);
  const [link, setLink] = useState<LinkState>("connecting");
  const [bridgeReachable, setBridgeReachable] = useState<boolean | null>(null);
  const [tab, setTab] = useState<Tab>("chat");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [byom, setByom] = useState<ByomSettings>(() => byomStore.load());
  const [draft, setDraft] = useState("");
  const [streaming, setStreaming] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastSeqRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const initialInvite = useMemo(() => {
    try {
      parseInviteInput(window.location.href);
      return window.location.href;
    } catch {
      return "";
    }
  }, []);
  const savedName = useMemo(() => {
    try {
      return window.sessionStorage.getItem("teyrin.collab.name") ?? "";
    } catch {
      return "";
    }
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem("teyrin.collab.theme", theme);
    } catch {
      // theme just won't persist
    }
  }, [theme]);

  useEffect(() => {
    lastSeqRef.current = room.lastSeq;
  }, [room.lastSeq]);

  const session = phase.kind === "active" ? phase.session : null;

  const endSession = useCallback(
    (title: string, detail: string) => {
      abortRef.current?.abort();
      sessionStore.clear();
      dispatch({ type: "reset" });
      setStreaming(null);
      setPhase({ kind: "ended", title, detail });
    },
    [sessionStore],
  );

  // Cloud Sync connection: catch-up with sinceSeq, then SSE / polling.
  useEffect(() => {
    if (!session) return;
    const connection = new CollabConnection({
      session,
      fetchImpl: window.fetch.bind(window),
      getLastSeq: () => lastSeqRef.current,
      onSnapshot: (snapshot) => dispatch({ type: "snapshot", snapshot }),
      onEvent: (event) => dispatch({ type: "event", event }),
      onLink: setLink,
      onRevoked: () =>
        endSession(
          "This invite was revoked",
          "The host revoked your access or the invite expired. Ask the host for a new invite link.",
        ),
      onFatal: (message) =>
        endSession(
          "Sync stopped",
          `The relay sent something unexpected: ${message}`,
        ),
    });
    void connection.start();
    return () => connection.stop();
  }, [session, endSession]);

  // Reachability of the host's live bridge (no credentials are sent).
  useEffect(() => {
    if (!session?.host) {
      setBridgeReachable(null);
      return;
    }
    const host = session.host;
    let cancelled = false;
    const probe = async () => {
      const ok = await probeLiveBridge(host, window.fetch.bind(window));
      if (!cancelled) setBridgeReachable(ok);
    };
    void probe();
    const timer = window.setInterval(() => void probe(), 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [session?.host, session]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [room.messages.length, streaming]);

  const role = session?.member.role ?? "viewer";
  const writable = canPost(role);

  const pill = computeStatusPill({
    hostingMode: room.room?.hostingMode ?? "cloud",
    hostStatus: room.hostStatus,
    hasHostLink: Boolean(session?.host),
    bridgeReachable,
  });

  const handleJoin = useCallback(
    async (input: { invite: string; relay: string; name: string }) => {
      const parsed = parseInviteInput(input.invite);
      // The typed relay address is only for a bare token; a link that already
      // names a relay or a PC host is never overridden by it.
      const relay =
        parsed.relay ??
        (!parsed.host && input.relay.trim() !== ""
          ? normalizeEndpoint(input.relay, "Relay address")
          : undefined);
      if (!relay && !parsed.host) {
        throw new Error("This invite needs a relay or host address.");
      }
      if (!parsed.token) throw new Error("This invite has no token.");
      const name = cleanDisplayName(input.name);
      const result = await joinInvite(
        {
          ...(relay ? { relay } : {}),
          ...(parsed.host ? { host: parsed.host } : {}),
          ...(parsed.room ? { room: parsed.room } : {}),
          token: parsed.token,
          displayName: name,
        },
        window.fetch.bind(window),
      );
      try {
        window.sessionStorage.setItem("teyrin.collab.name", name);
      } catch {
        // optional convenience only
      }
      sessionStore.save(result.session);
      dispatch({ type: "reset" });
      dispatch({ type: "snapshot", snapshot: result.snapshot });
      // The invite token is single-use input; remove it from the address bar.
      window.history.replaceState(
        null,
        "",
        stripInviteParams(window.location.href),
      );
      setPhase({ kind: "active", session: result.session });
    },
    [sessionStore],
  );

  const handleFailure = useCallback(
    (failure: unknown) => {
      if (failure instanceof SessionRevokedError) {
        endSession(
          "This invite was revoked",
          "The host revoked your access or the invite expired.",
        );
        return;
      }
      setNotice(
        failure instanceof Error ? failure.message : "Something went wrong.",
      );
    },
    [endSession],
  );

  const post = useCallback(
    async (
      payload: Parameters<typeof postRoomEvent>[1]["payload"],
      extra?: { modelLabel?: string },
    ) => {
      if (!session) return null;
      const event = await postRoomEvent(
        session,
        {
          classification: "internal",
          payload,
          ...(extra?.modelLabel ? { modelLabel: extra.modelLabel } : {}),
          guestKey: byomStore.load().apiKey,
        },
        window.fetch.bind(window),
      );
      dispatch({ type: "event", event });
      return event;
    },
    [session, byomStore],
  );

  const send = async (askModel: boolean) => {
    const text = draft.trim();
    if (!session || text === "" || !writable) return;
    setNotice(null);
    try {
      const payload = newMessagePayload(text);
      await post(payload);
      setDraft("");
      if (!askModel) return;
      const settings = byomStore.load();
      const prompt = buildRoomPrompt(
        [
          ...room.messages,
          {
            seq: 0,
            id: "pending",
            text,
            timestamp: new Date().toISOString(),
            author: {
              id: session.member.id,
              displayName: session.member.displayName,
              kind: "collaborator",
              role: session.member.role,
            },
          } satisfies SharedMessage,
        ],
        session.member.id,
      );
      const controller = new AbortController();
      abortRef.current = controller;
      setStreaming("");
      let reply = "";
      try {
        const result = await streamChat({
          settings,
          session,
          messages: prompt,
          fetchImpl: window.fetch.bind(window),
          signal: controller.signal,
          onDelta: (delta) => {
            reply += delta;
            setStreaming(reply);
          },
        });
        if (result.text.trim() !== "") {
          await post(newMessagePayload(result.text), {
            modelLabel: modelLabelFor(settings),
          });
        }
        if (result.fellBackToRelay) {
          setNotice(
            "Direct request was blocked by the provider, so this reply went through the relay pass-through (Automatic mode). Choose 'Direct from this browser only' to forbid that.",
          );
        }
      } catch (failure) {
        if (controller.signal.aborted) {
          setNotice("Stopped.");
        } else {
          handleFailure(failure);
        }
      } finally {
        abortRef.current = null;
        setStreaming(null);
      }
    } catch (failure) {
      handleFailure(failure);
    }
  };

  const running = openRuns(room);
  const generating = streaming !== null;
  const stoppable = generating || (writable && running.length > 0);

  const stop = useCallback(async () => {
    abortRef.current?.abort();
    if (!session || !canPost(session.member.role)) return;
    // PC-Hosted bridge links cannot post stop events; the host has its own Stop.
    if (sessionTransport(session) === "host") return;
    const run = openRuns(room).at(-1);
    if (!run) return;
    try {
      await post({
        type: "run.stopped",
        runId: run.runId,
        reason: `Stopped by ${session.member.displayName}`,
      });
    } catch (failure) {
      handleFailure(failure);
    }
  }, [session, room, post, handleFailure]);

  // Escape is the always-available stop hotkey (when no modal drawer is open).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && stoppable && !drawerOpen) void stop();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stoppable, stop, drawerOpen]);

  const propose = useCallback(
    async (command: string) => {
      if (!session) return;
      await post(await buildCommandProposal(session, command));
    },
    [session, post],
  );

  const leave = () => {
    abortRef.current?.abort();
    sessionStore.clear();
    dispatch({ type: "reset" });
    setDrawerOpen(false);
    setPhase({ kind: "connect" });
  };

  const toggleTheme = () => setTheme(theme === "dark" ? "light" : "dark");

  if (phase.kind === "connect") {
    return (
      <>
        <div className="floating">
          <button
            type="button"
            className="btn btn--ghost btn--compact"
            onClick={toggleTheme}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
          >
            {theme === "dark" ? "Light" : "Dark"}
          </button>
        </div>
        <ConnectScreen
          initialInvite={initialInvite}
          initialName={savedName}
          onJoin={handleJoin}
        />
      </>
    );
  }

  if (phase.kind === "ended") {
    return (
      <main className="connect">
        <section className="card connect__card" role="alert">
          <h1>{phase.title}</h1>
          <p>{phase.detail}</p>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => setPhase({ kind: "connect" })}
          >
            Enter a new invite
          </button>
        </section>
      </main>
    );
  }

  return (
    <RoomView
      session={phase.session}
      room={room}
      link={link}
      pill={pill}
      tab={tab}
      theme={theme}
      byom={byom}
      byomStore={byomStore}
      drawerOpen={drawerOpen}
      draft={draft}
      streaming={streaming}
      notice={notice}
      stoppable={stoppable}
      scrollRef={scrollRef}
      onTabChange={setTab}
      onToggleTheme={toggleTheme}
      onOpenDrawer={() => setDrawerOpen(true)}
      onCloseDrawer={() => setDrawerOpen(false)}
      onByomChange={setByom}
      onDraftChange={setDraft}
      onSend={(askModel) => void send(askModel)}
      onStop={() => void stop()}
      onLeave={leave}
      onDismissNotice={() => setNotice(null)}
      onPropose={async (command) => {
        try {
          await propose(command);
        } catch (failure) {
          if (failure instanceof SessionRevokedError) handleFailure(failure);
          throw failure;
        }
      }}
    />
  );
}
