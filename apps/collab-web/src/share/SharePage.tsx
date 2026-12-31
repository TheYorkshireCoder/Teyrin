import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";

import {
  explain,
  forget,
  join,
  Room,
  type RoomMessage,
  type SavedRoom,
  type SharedChat,
  type SharedItem,
  type ShareInvite,
} from "./room";

/** The same display of answers as in Teyrin itself. */
const Answer = lazy(async () => ({
  default: (
    await import("../../../desktop/src/renderer/markdown/MarkdownContent")
  ).MarkdownContent,
}));

const REFRESH_MS = 60_000;
const PICTURE = /\.(?:gif|jpe?g|png|svg|webp)$/iu;
const TEXT = /\.(?:csv|jsonl?|log|md|toml|tsv|txt|xml|ya?ml)$/iu;
const LONGEST_TEXT = 200_000;

const time = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  month: "short",
});
const day = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

function size(bytes: number): string {
  if (bytes < 1_024) return `${bytes} bytes`;
  const kb = bytes / 1_024;
  return kb < 1_024 ? `${Math.round(kb)} KB` : `${(kb / 1_024).toFixed(1)} MB`;
}

export function SharePage({
  invite,
  link,
  saved,
}: {
  readonly invite: ShareInvite | undefined;
  readonly link: string;
  readonly saved: SavedRoom | undefined;
}) {
  const [room, setRoom] = useState<Room | undefined>(() =>
    saved ? Room.resume(saved, link) : undefined,
  );
  const [left, setLeft] = useState(false);
  if (room) {
    return (
      <Project
        key={room.session.sessionToken}
        onLeave={() => {
          forget(sessionStorage);
          room.close();
          setRoom(undefined);
          setLeft(true);
        }}
        room={room}
      />
    );
  }
  if (left || !invite) {
    return (
      <Notice
        title={left ? "You've left the project" : "Open your invite link"}
      >
        {left
          ? "Open the invite link again if you want to come back."
          : "This page shows a project somebody has shared with you. Open the whole link they sent, or ask them for a new one."}
      </Notice>
    );
  }
  return <Join invite={invite} link={link} onJoined={setRoom} />;
}

function Notice({
  children,
  title,
}: {
  readonly children: React.ReactNode;
  readonly title: string;
}) {
  return (
    <main className="share-card">
      <Brand />
      <h1>{title}</h1>
      <p>{children}</p>
    </main>
  );
}

function Brand() {
  return (
    <a className="share-brand" href="https://teyrin.app/" rel="noreferrer">
      <img alt="" height="24" src="/img/icon.png" width="24" />
      Teyrin
    </a>
  );
}

function Join({
  invite,
  link,
  onJoined,
}: {
  readonly invite: ShareInvite;
  readonly link: string;
  readonly onJoined: (room: Room) => void;
}) {
  const [name, setName] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState("");

  async function open(event: FormEvent) {
    event.preventDefault();
    const displayName = name.trim();
    if (!displayName || isBusy) return;
    setIsBusy(true);
    setError("");
    try {
      onJoined(await join({ displayName, invite, link }, sessionStorage));
    } catch (problem) {
      setError(explain(problem));
      setIsBusy(false);
    }
  }

  return (
    <main className="share-card">
      <Brand />
      <h1>You&rsquo;ve been invited to a project</h1>
      <p>You don&rsquo;t need an account. Say who you are, then have a look.</p>
      <form onSubmit={(event) => void open(event)}>
        <label htmlFor="share-name">Your name</label>
        <input
          autoComplete="name"
          autoFocus
          id="share-name"
          maxLength={80}
          onChange={(event) => setName(event.target.value)}
          value={name}
        />
        <button
          className="share-button share-button--main"
          disabled={!name.trim() || isBusy}
          type="submit"
        >
          {isBusy ? "Opening…" : "Open the project"}
        </button>
      </form>
      <p aria-live="polite" className="share-error" role="status">
        {error}
      </p>
      <p className="share-small">
        The project stays on the computer that shared it. What passes between it
        and this page is encrypted, so our service can&rsquo;t read it on the
        way.
      </p>
    </main>
  );
}

type Open = "messages" | SharedItem | undefined;

const STATUS = {
  busy: "Too busy just now",
  connecting: "Connecting…",
  identity: "Can't connect",
  live: "Connected",
  network: "Reconnecting…",
  offline: "Their computer is offline",
} as const;

function Project({
  onLeave,
  room,
}: {
  readonly onLeave: () => void;
  readonly room: Room;
}) {
  const view = useSyncExternalStore(room.subscribe, () => room.view);
  const [open, setOpen] = useState<Open>(undefined);
  const [seen, setSeen] = useState(0);
  const { items } = view;

  useEffect(() => {
    room.start();
    const refresh = () => {
      if (document.visibilityState === "visible") void room.refresh();
    };
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [room]);

  useEffect(() => {
    if (view.name) document.title = `${view.name} · Teyrin`;
  }, [view.name]);

  useEffect(() => {
    if (view.ended) forget(sessionStorage);
  }, [view.ended]);

  if (view.ended) {
    return <Notice title="This share has ended">{view.ended}</Notice>;
  }

  const others = view.messages.filter(
    ({ authorId }) => authorId !== room.session.member.id,
  ).length;
  const unread = open === "messages" ? 0 : others - seen;
  // What's open may since have been renamed, changed or withdrawn.
  const current =
    typeof open === "object"
      ? (items?.find(({ id }) => id === open.id) ?? undefined)
      : undefined;
  const isWithdrawn = typeof open === "object" && items && !current;
  const choose = (next: Open) => {
    if (open === "messages" || next === "messages") setSeen(others);
    setOpen(next);
  };

  return (
    <div className="share" data-open={open !== undefined}>
      <header className="share-top">
        <div>
          <h1>{view.name || "Shared project"}</h1>
          {view.ownerName && view.ownerName !== "Owner" && (
            <p className="share-small">Shared by {view.ownerName}</p>
          )}
        </div>
        <span
          className="share-status"
          data-live={view.status === "live"}
          role="status"
        >
          {STATUS[view.status]}
        </span>
        <button className="share-button" onClick={onLeave} type="button">
          Leave
        </button>
      </header>
      <nav aria-label="Project" className="share-list">
        <button
          aria-current={open === "messages"}
          onClick={() => choose("messages")}
          type="button"
        >
          <span>Messages</span>
          {unread > 0 && <b aria-label={`${unread} new`}>{unread}</b>}
        </button>
        <List
          empty="No chats are shared yet."
          items={items?.filter(({ kind }) => kind === "chat")}
          onOpen={choose}
          open={current}
          title="Chats"
        />
        <List
          empty="No files are shared yet."
          items={items?.filter(({ kind }) => kind === "file")}
          onOpen={choose}
          open={current}
          title="Files"
        />
      </nav>
      <main className="share-main">
        {open !== undefined && (
          <button
            className="share-button share-back"
            onClick={() => choose(undefined)}
            type="button"
          >
            ← Everything
          </button>
        )}
        {open === undefined && (
          <p className="share-empty">
            {view.status === "live"
              ? "Choose a chat or file to open it."
              : view.status === "connecting"
                ? "Opening the project…"
                : "The project opens here once their computer is connected. This page keeps trying by itself."}
          </p>
        )}
        {isWithdrawn && (
          <p className="share-empty">That isn&rsquo;t shared any more.</p>
        )}
        {open === "messages" && (
          <Messages messages={view.messages} room={room} />
        )}
        {current?.kind === "chat" && (
          <Chat item={current} key={current.id} room={room} />
        )}
        {current?.kind === "file" && (
          <File item={current} key={current.id} room={room} />
        )}
      </main>
    </div>
  );
}

function List({
  empty,
  items,
  onOpen,
  open,
  title,
}: {
  readonly empty: string;
  readonly items: readonly SharedItem[] | undefined;
  readonly onOpen: (item: SharedItem) => void;
  readonly open: SharedItem | undefined;
  readonly title: string;
}) {
  return (
    <section>
      <h2>{title}</h2>
      {items?.length === 0 && <p className="share-small">{empty}</p>}
      {items?.map((item) => (
        <button
          aria-current={open?.id === item.id}
          key={item.id}
          onClick={() => onOpen(item)}
          type="button"
        >
          <span>{item.fileName ?? item.title}</span>
          <small>{day.format(new Date(item.updatedAt))}</small>
        </button>
      ))}
    </section>
  );
}

function Chat({
  item,
  room,
}: {
  readonly item: SharedItem;
  readonly room: Room;
}) {
  const [chat, setChat] = useState<SharedChat>();
  const [error, setError] = useState("");
  useEffect(() => {
    let isCurrent = true;
    room.readChat(item.id).then(
      (next) => {
        if (!isCurrent) return;
        setChat(next);
        setError("");
      },
      (problem: unknown) => {
        if (isCurrent) setError(explain(problem));
      },
    );
    return () => {
      isCurrent = false;
    };
    // Read again whenever the chat has moved on.
  }, [item.id, item.updatedAt, room]);

  return (
    <article className="share-chat">
      <h2>{item.title}</h2>
      {error && <p className="share-error">{error}</p>}
      {!chat && !error && <p className="share-empty">Opening the chat…</p>}
      {chat?.messages.length === 0 && (
        <p className="share-empty">Nothing has been said in this chat yet.</p>
      )}
      {chat?.messages.map(({ content, role }, index) => (
        <section data-role={role} key={index}>
          <h3>{role === "user" ? "Question" : "Teyrin"}</h3>
          {role === "user" ? (
            <p className="share-plain">{content}</p>
          ) : (
            <Suspense fallback={<p className="share-plain">{content}</p>}>
              <Answer
                content={content}
                onOpenLink={(url) =>
                  window.open(url, "_blank", "noopener,noreferrer")
                }
              />
            </Suspense>
          )}
        </section>
      ))}
    </article>
  );
}

function File({
  item,
  room,
}: {
  readonly item: SharedItem;
  readonly room: Room;
}) {
  const name = item.fileName ?? item.title;
  const isPicture = PICTURE.test(name);
  const isText = TEXT.test(name) && (item.sizeBytes ?? 0) <= LONGEST_TEXT;
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    if (!isPicture && !isText) return undefined;
    let url = "";
    let isCurrent = true;
    room
      .readFile(item.id)
      .then(async (file) => {
        if (!isCurrent) return;
        if (isPicture) {
          // A picture type the browser draws, and can't run.
          url = URL.createObjectURL(
            name.toLowerCase().endsWith(".svg")
              ? new Blob([file], { type: "image/svg+xml" })
              : file,
          );
          setPreview(url);
        } else {
          setPreview(await file.text());
        }
      })
      .catch((problem: unknown) => {
        if (isCurrent) setError(explain(problem));
      });
    return () => {
      isCurrent = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [isPicture, isText, item.id, name, room]);

  async function download() {
    setIsBusy(true);
    setError("");
    try {
      const url = URL.createObjectURL(await room.readFile(item.id));
      const anchor = document.createElement("a");
      anchor.download = name;
      anchor.href = url;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (problem) {
      setError(explain(problem));
    }
    setIsBusy(false);
  }

  return (
    <article className="share-file">
      <h2>{name}</h2>
      <p className="share-small">
        {item.sizeBytes === undefined ? "" : `${size(item.sizeBytes)} · `}
        {day.format(new Date(item.updatedAt))}
      </p>
      <button
        className="share-button share-button--main"
        disabled={isBusy}
        onClick={() => void download()}
        type="button"
      >
        {isBusy ? "Downloading…" : "Download"}
      </button>
      {error && <p className="share-error">{error}</p>}
      {isPicture && preview && <img alt={item.title} src={preview} />}
      {isText &&
        preview &&
        (name.toLowerCase().endsWith(".md") ? (
          <Suspense fallback={<pre>{preview}</pre>}>
            <Answer content={preview} />
          </Suspense>
        ) : (
          <pre>{preview}</pre>
        ))}
    </article>
  );
}

function Messages({
  messages,
  room,
}: {
  readonly messages: readonly RoomMessage[];
  readonly room: Room;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const { id: me, role } = room.session.member;

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (!text.trim() || isBusy) return;
    setIsBusy(true);
    setError("");
    try {
      await room.post(text.trim());
      setText("");
    } catch (problem) {
      setError(explain(problem));
    }
    setIsBusy(false);
  }

  return (
    <section className="share-messages">
      <h2>Messages</h2>
      {messages.length === 0 && (
        <p className="share-empty">
          No messages yet. Everyone with an invite can read what&rsquo;s written
          here.
        </p>
      )}
      <ol>
        {messages.map((message) => (
          <li data-mine={message.authorId === me} key={message.id}>
            <small>
              {message.authorId === me ? "You" : message.authorName} ·{" "}
              {time.format(new Date(message.at))}
            </small>
            <p className="share-plain">{message.text}</p>
          </li>
        ))}
      </ol>
      <div ref={end} />
      {error && <p className="share-error">{error}</p>}
      {role === "viewer" ? (
        <p className="share-small">Your invite lets you read, not write.</p>
      ) : (
        <form onSubmit={(event) => void send(event)}>
          <textarea
            aria-label="Write a message"
            maxLength={20_000}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder="Write a message"
            rows={2}
            value={text}
          />
          <button
            className="share-button share-button--main"
            disabled={!text.trim() || isBusy}
            type="submit"
          >
            Send
          </button>
        </form>
      )}
    </section>
  );
}
