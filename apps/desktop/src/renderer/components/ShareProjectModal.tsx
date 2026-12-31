import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";

import "../styles/collab-share.css";

import { Dialog, Icon } from "../components";
import { errorMessage, relativeTime } from "../types/app";
import { THIS_COMPUTER } from "../utils/platform-copy";
import { formatRegionalDate } from "../utils/regional";

type Item = CollabItemGlobalView;
type Shared = CollabSharedItemsGlobalView;
type State = Awaited<ReturnType<CollabBridgeGlobalView["getState"]>>;

const EXPIRIES = [
  { hours: 24, label: "1 day" },
  { hours: 24 * 7, label: "1 week" },
  { hours: 24 * 30, label: "30 days" },
] as const;

const CONNECTION = {
  connecting: "Connecting…",
  off: "Nobody can open it yet. Create a link to share it.",
  offline: "Not connected just now. Check this computer is online.",
  online: "Ready. People with a link can open it now.",
  unavailable: "Sharing isn't available in this copy of Teyrin.",
} as const;

function isChosen({ id, uploaded }: Item, shared: Shared): boolean {
  return (
    !shared.excluded.includes(id) &&
    (shared.included.includes(id) || (!uploaded && shared.newItems))
  );
}

/** A document made in a chat goes with it, so it can't be shared without one. */
function isShared(item: Item, items: readonly Item[], shared: Shared): boolean {
  return (
    isChosen(item, shared) &&
    (item.kind === "chat" ||
      item.uploaded === true ||
      items.some(
        (chat) => item.chatIds?.includes(chat.id) && isChosen(chat, shared),
      ))
  );
}

/** Everything but the owner's own uploads, and nothing added later. */
function firstChoice(items: readonly Item[]): Shared {
  return {
    excluded: [],
    included: items.filter(({ uploaded }) => !uploaded).map(({ id }) => id),
    newItems: false,
  };
}

/** Lets other people open a project's chats and files in their browser. */
export function ShareProjectModal({
  onClose,
  projectId,
  projectName,
}: {
  readonly onClose: () => void;
  readonly projectId: string;
  readonly projectName: string;
}) {
  const bridge = window.teyrin?.collab;
  const [items, setItems] = useState<readonly Item[]>();
  const [state, setState] = useState<State>(null);
  const [shared, setShared] = useState<Shared>();
  const [role, setRole] = useState<"editor" | "viewer">("viewer");
  const [hours, setHours] = useState<number>(EXPIRIES[1].hours);
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [isEnding, setIsEnding] = useState(false);
  const [error, setError] = useState("");
  /** Choices are saved one after another, so the last one made wins. */
  const saving = useRef<Promise<unknown>>(Promise.resolve());

  const refresh = useCallback(async () => {
    if (!bridge) return;
    const next = await bridge.getState(projectId);
    setState(next);
    if (next?.share.unreadMessages) await bridge.markRead(projectId);
  }, [bridge, projectId]);

  useEffect(() => {
    if (!bridge) return undefined;
    let isOpen = true;
    void Promise.all([bridge.listItems(projectId), bridge.getState(projectId)])
      .then(([listed, current]) => {
        if (!isOpen) return;
        setItems(listed);
        setState(current);
        setShared(current?.share.shared ?? firstChoice(listed));
        if (current?.share.unreadMessages) void bridge.markRead(projectId);
      })
      .catch((cause) => {
        if (isOpen) {
          setError(errorMessage(cause, "This project could not be read."));
        }
      });
    const stop = bridge.onChanged((change) => {
      if (isOpen && change.projectId === projectId) {
        void refresh().catch(() => undefined);
      }
    });
    return () => {
      isOpen = false;
      stop();
    };
  }, [bridge, projectId, refresh]);

  async function run(failed: string, action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
      return true;
    } catch (cause) {
      setError(errorMessage(cause, failed));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function save(next: Shared): Promise<unknown> {
    const saved = saving.current
      .catch(() => undefined)
      .then(() =>
        bridge!.createOrUpdateShare({ projectId, projectName, shared: next }),
      );
    saving.current = saved;
    return saved;
  }

  /** Applies straight away once the project is shared. */
  function choose(next: Shared) {
    const before = shared;
    setShared(next);
    if (!state) return;
    setError("");
    void save(next).catch((cause) => {
      // Never leave a box unticked for something people can still open.
      setShared((now) => (now === next ? before : now));
      setError(errorMessage(cause, "That choice could not be saved."));
    });
  }

  function tick(changed: readonly Item[], isTicked: boolean) {
    if (!shared) return;
    const ids = new Set(changed.map(({ id }) => id));
    const without = (list: readonly string[]) =>
      list.filter((id) => !ids.has(id));
    choose({
      ...shared,
      excluded: [...without(shared.excluded), ...(isTicked ? [] : ids)],
      included: [...without(shared.included), ...(isTicked ? ids : [])],
    });
  }

  function createLink(event: FormEvent) {
    event.preventDefault();
    if (!shared) return;
    setCopied(false);
    void run("The link could not be made.", async () => {
      await save(shared);
      const made = await bridge!.createInvite({
        expiresInHours: hours,
        projectId,
        role,
      });
      setLink(made.link);
    });
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setError("The link could not be copied. Select it and copy it yourself.");
    }
  }

  const invites = state?.share.invites.filter(({ active }) => active) ?? [];
  const sharedCount =
    items && shared
      ? items.filter((item) => isShared(item, items, shared)).length
      : 0;
  const isPaused = state?.share.paused === true;

  return (
    <Dialog
      ariaLabel={`Share ${projectName}`}
      className="page-dialog share-dialog"
      onClose={onClose}
    >
      <header className="page-dialog__head">
        <h2>Share {projectName}</h2>
        <button
          aria-label="Close"
          className="icon-button"
          onClick={onClose}
          type="button"
        >
          <Icon name="close" />
        </button>
      </header>
      <p className="form__summary">
        People open a link in their browser, with no account needed. They see
        only what you tick, while Teyrin is open on {THIS_COMPUTER}.
      </p>
      {state && (
        <p
          className="share-dialog__state"
          data-state={isPaused ? "paused" : state.share.link}
          role="status"
        >
          {isPaused
            ? "Paused. Nobody can open it until you carry on."
            : CONNECTION[state.share.link]}
        </p>
      )}
      {error && (
        <p className="form__error" role="alert">
          {error}
        </p>
      )}
      {!bridge && <p className="form__error">{CONNECTION.unavailable}</p>}

      {items && shared && (
        <>
          <section className="share-dialog__part">
            <h3>What they can see</h3>
            {items.length === 0 ? (
              <p className="muted">
                There are no chats or files in this project yet.
              </p>
            ) : (
              <div className="share-dialog__items">
                <ItemList
                  items={items}
                  kind="chat"
                  onTick={tick}
                  shared={shared}
                />
                <ItemList
                  items={items}
                  kind="file"
                  onTick={tick}
                  shared={shared}
                />
              </div>
            )}
            <label className="share-dialog__tick">
              <input
                checked={shared.newItems}
                onChange={({ target }) => {
                  // What is ticked now stays ticked, and the rest doesn't.
                  const ids = (isTicked: boolean) =>
                    items
                      .filter((item) => isChosen(item, shared) === isTicked)
                      .map(({ id }) => id);
                  choose({
                    excluded: [...new Set([...shared.excluded, ...ids(false)])],
                    included: [...new Set([...shared.included, ...ids(true)])],
                    newItems: target.checked,
                  });
                }}
                type="checkbox"
              />
              <span>Also share new chats, and what Teyrin makes in them</span>
            </label>
          </section>

          <form className="form" onSubmit={createLink}>
            <h3>Invite somebody</h3>
            <div className="form__row">
              <label className="field">
                <span>They can</span>
                <select
                  onChange={({ target }) =>
                    setRole(target.value === "editor" ? "editor" : "viewer")
                  }
                  value={role}
                >
                  <option value="viewer">Read</option>
                  <option value="editor">Read and send messages</option>
                </select>
              </label>
              <label className="field">
                <span>The link lasts</span>
                <select
                  onChange={({ target }) => setHours(Number(target.value))}
                  value={hours}
                >
                  {EXPIRIES.map((expiry) => (
                    <option key={expiry.hours} value={expiry.hours}>
                      {expiry.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="form__actions">
              <button
                className="primary-button"
                disabled={busy || isPaused || sharedCount === 0}
                type="submit"
              >
                {link ? "Create another link" : "Create link"}
              </button>
            </div>
          </form>
          {link && (
            <div className="share-dialog__link">
              <div>
                <input
                  aria-label="Link to send"
                  onFocus={({ target }) => target.select()}
                  readOnly
                  value={link}
                />
                <button
                  className="secondary-button"
                  onClick={() => void copyLink()}
                  type="button"
                >
                  <Icon name={copied ? "check" : "copy"} />
                  <span>{copied ? "Copied" : "Copy"}</span>
                </button>
              </div>
              <p className="muted">
                Anybody with this link can get in, so send it only to the people
                you mean. It isn&rsquo;t shown again.
              </p>
            </div>
          )}
        </>
      )}

      {state && invites.length > 0 && (
        <section className="share-dialog__part">
          <h3>Links in use</h3>
          <ul className="share-dialog__links">
            {invites.map((invite) => {
              const people = state.share.members.filter(
                ({ inviteId, removed }) => inviteId === invite.id && !removed,
              );
              return (
                <li key={invite.id}>
                  <div>
                    <strong>
                      {people.length > 0
                        ? people
                            .map(({ connected, displayName }) =>
                              connected ? `${displayName} (here)` : displayName,
                            )
                            .join(", ")
                        : "Not opened yet"}
                    </strong>
                    <small>
                      {invite.role === "viewer"
                        ? "Can read"
                        : "Can read and send messages"}{" "}
                      · until {formatRegionalDate(new Date(invite.expiresAt))}
                    </small>
                  </div>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run("The link could not be ended.", async () => {
                        await bridge!.revokeInvite(projectId, invite.id);
                        setLink("");
                      })
                    }
                    type="button"
                  >
                    End link
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {state && (invites.length > 0 || state.messages.length > 0) && (
        <Messages
          messages={state.messages}
          onSend={(text) =>
            run("The message could not be sent.", () =>
              bridge!.postMessage(projectId, text),
            )
          }
        />
      )}

      {state && (
        <footer className="share-dialog__foot">
          {isEnding ? (
            <>
              <p>Every link stops working and the messages are deleted.</p>
              <button
                className="secondary-button"
                onClick={() => setIsEnding(false)}
                type="button"
              >
                Keep sharing
              </button>
              <button
                className="danger-button"
                disabled={busy}
                onClick={() =>
                  void run("Sharing could not be stopped.", () =>
                    bridge!.endShare(projectId),
                  ).then((done) => done && onClose())
                }
                type="button"
              >
                Stop sharing
              </button>
            </>
          ) : (
            <>
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() =>
                  void run("That could not be changed.", () =>
                    bridge!.pauseLiveHost(projectId, !isPaused),
                  )
                }
                type="button"
              >
                {isPaused ? "Carry on sharing" : "Pause"}
              </button>
              <button
                className="secondary-button"
                onClick={() => setIsEnding(true)}
                type="button"
              >
                Stop sharing…
              </button>
            </>
          )}
        </footer>
      )}
    </Dialog>
  );
}

function ItemList({
  items,
  kind,
  onTick,
  shared,
}: {
  readonly items: readonly Item[];
  readonly kind: Item["kind"];
  readonly onTick: (items: readonly Item[], isTicked: boolean) => void;
  readonly shared: Shared;
}) {
  const listed = items.filter((item) => item.kind === kind);
  if (listed.length === 0) return null;
  const areAllTicked = listed.every((item) => isShared(item, items, shared));
  const title = kind === "chat" ? "Chats" : "Files";
  return (
    <fieldset>
      <legend>{title}</legend>
      <button
        aria-label={`${areAllTicked ? "Untick" : "Tick"} all ${title.toLowerCase()}`}
        className="text-button"
        onClick={() => onTick(listed, !areAllTicked)}
        type="button"
      >
        {areAllTicked ? "Untick all" : "Tick all"}
      </button>
      {listed.map((item) => {
        const needsChat =
          kind === "file" &&
          !item.uploaded &&
          !items.some(
            (chat) => item.chatIds?.includes(chat.id) && isChosen(chat, shared),
          );
        return (
          <label className="share-dialog__tick" key={item.id}>
            <input
              checked={isShared(item, items, shared)}
              disabled={needsChat}
              onChange={({ target }) => onTick([item], target.checked)}
              type="checkbox"
            />
            <span>
              {item.title}
              {needsChat && <small> Shared only with its chat</small>}
              {item.uploaded && <small> Added by you</small>}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

function Messages({
  messages,
  onSend,
}: {
  readonly messages: readonly CollabMessageGlobalView[];
  readonly onSend: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [messages.length]);

  return (
    <section className="share-dialog__part">
      <h3>Messages</h3>
      {messages.length === 0 ? (
        <p className="muted">
          Anything you write here is seen by everybody you&rsquo;ve invited.
        </p>
      ) : (
        <ol className="share-dialog__messages" ref={list}>
          {messages.map((message) => (
            <li key={message.id}>
              <small>
                {message.fromOwner ? "You" : message.authorName} ·{" "}
                {relativeTime(message.at)}
              </small>
              <p>{message.text}</p>
            </li>
          ))}
        </ol>
      )}
      <form
        className="share-dialog__write"
        onSubmit={(event) => {
          event.preventDefault();
          if (!text.trim()) return;
          void onSend(text.trim()).then((sent) => sent && setText(""));
        }}
      >
        <input
          aria-label="Write to everybody invited"
          maxLength={4_000}
          onChange={({ target }) => setText(target.value)}
          placeholder="Write a message"
          value={text}
        />
        <button
          className="secondary-button"
          disabled={!text.trim()}
          type="submit"
        >
          Send
        </button>
      </form>
    </section>
  );
}
