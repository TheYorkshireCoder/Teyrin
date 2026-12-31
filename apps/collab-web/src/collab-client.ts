import {
  assertCollabRoom,
  assertCollabSyncEvent,
  isCollabHostStatus,
  isCollabRole,
} from "@teyrin/collab-protocol";
import type {
  CollabApprovalProposalV1,
  CollabAuthorV1,
  CollabHostStatusV1,
  CollabHostingModeV1,
  CollabMemberV1,
  CollabProposalStatusV1,
  CollabRoleV1,
  CollabRoomV1,
  CollabSyncEventV1,
  CollabSyncPayloadV1,
} from "@teyrin/collab-protocol";

/**
 * Guest-side collaboration client: invite parsing, relay join, monotonic sync
 * (poll + SSE), the room-state reducer and the live-status pill.
 *
 * Everything received from the room (messages, files, diffs, terminal text)
 * is untrusted data. It is only ever stored and displayed; it can never change
 * the guest's role, permissions or which actions are allowed. The role comes
 * solely from the relay's join response.
 */

// --- Errors ----------------------------------------------------------------

export class InviteParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InviteParseError";
  }
}

/** The relay answered 401: the invite or session was revoked or expired. */
export class SessionRevokedError extends Error {
  constructor(message = "This invite or session is no longer valid.") {
    super(message);
    this.name = "SessionRevokedError";
  }
}

export class RelayHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RelayHttpError";
  }
}

export class ViewerReadOnlyError extends Error {
  constructor() {
    super("Viewers can read this room but cannot post to it.");
    this.name = "ViewerReadOnlyError";
  }
}

/** Raised before sending anything that contains the guest's own API key. */
export class KeyLeakError extends Error {
  constructor() {
    super("Blocked: this content contains your API key and was not sent.");
    this.name = "KeyLeakError";
  }
}

export class ProtocolFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolFailure";
  }
}

// --- Invite parsing --------------------------------------------------------

export interface InviteLink {
  readonly relay?: string;
  readonly host?: string;
  readonly room?: string;
  readonly token?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{8,512}$/;
const ROOM_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** https anywhere, plain http only for loopback; no embedded credentials. */
export function normalizeEndpoint(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new InviteParseError(`${label} is not a valid URL.`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new InviteParseError(`${label} must not contain credentials.`);
  }
  const secure = url.protocol === "https:";
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !loopback) {
    throw new InviteParseError(
      `${label} must use https (plain http is only allowed for localhost).`,
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * Accepts a full invite link (`?relay=&host=&room=&token=` in the query or the
 * fragment), a bare query string, or a bare token.
 */
export function parseInviteInput(input: string): InviteLink {
  const text = input.trim();
  if (text === "") {
    throw new InviteParseError("Paste an invite link or token.");
  }
  let params: URLSearchParams | undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new InviteParseError("That invite link is not a valid URL.");
    }
    params = new URLSearchParams(url.search);
    const fromHash = new URLSearchParams(url.hash.replace(/^#\??/, ""));
    for (const [key, value] of fromHash) params.set(key, value);
  } else if (text.startsWith("?") || /(^|&)token=/.test(text)) {
    params = new URLSearchParams(text.replace(/^\?/, ""));
  }

  if (!params) {
    if (!TOKEN_PATTERN.test(text)) {
      throw new InviteParseError("That does not look like an invite token.");
    }
    return { token: text };
  }

  const link: { relay?: string; host?: string; room?: string; token?: string } =
    {};
  const relay = params.get("relay");
  const host = params.get("host");
  const room = params.get("room");
  const token = params.get("token");
  if (relay) link.relay = normalizeEndpoint(relay, "Relay address");
  if (host) link.host = normalizeEndpoint(host, "Host address");
  if (room) {
    if (!ROOM_PATTERN.test(room)) {
      throw new InviteParseError("The room id in that link is not valid.");
    }
    link.room = room;
  }
  if (token) {
    if (!TOKEN_PATTERN.test(token)) {
      throw new InviteParseError("The invite token in that link is not valid.");
    }
    link.token = token;
  }
  if (Object.keys(link).length === 0) {
    throw new InviteParseError("No invite details were found in that link.");
  }
  return link;
}

/** Removes the one-time invite parameters from a page address. */
export function stripInviteParams(href: string): string {
  const url = new URL(href, "http://placeholder.invalid");
  for (const key of ["relay", "host", "room", "token"]) {
    url.searchParams.delete(key);
  }
  const hash = new URLSearchParams(url.hash.replace(/^#\??/, ""));
  for (const key of ["relay", "host", "room", "token"]) hash.delete(key);
  const hashText = hash.toString();
  return `${url.pathname}${url.search}${hashText ? `#${hashText}` : ""}`;
}

// --- Roles -----------------------------------------------------------------

export function canPost(role: CollabRoleV1): boolean {
  return role !== "viewer";
}

export function assertCanPost(role: CollabRoleV1): void {
  if (!canPost(role)) throw new ViewerReadOnlyError();
}

export function roleLabel(role: CollabRoleV1): string {
  switch (role) {
    case "viewer":
      return "Viewer";
    case "editor":
      return "Editor";
    case "trusted_collaborator":
      return "Trusted collaborator";
  }
}

// --- Relay HTTP ------------------------------------------------------------

export interface GuestSession {
  /** Cloud/Hybrid: the relay that owns the room. Absent for PC-Hosted links. */
  readonly relay?: string;
  /** PC-Hosted Live bridge. With no `relay`, this is where the room lives. */
  readonly host?: string;
  readonly roomId: string;
  readonly sessionToken: string;
  readonly member: CollabMemberV1;
  readonly expiresAt: string;
}

/** `relay` when a relay owns the room, otherwise the PC-Hosted bridge. */
export function sessionTransport(
  session: Pick<GuestSession, "relay" | "host">,
): "relay" | "host" {
  return session.relay ? "relay" : "host";
}

/** Room-scoped endpoint on whichever server owns this session. */
export function roomEndpoint(
  session: Pick<GuestSession, "relay" | "host" | "roomId">,
  suffix: string,
): string {
  const room = encodeURIComponent(session.roomId);
  if (session.relay) return `${session.relay}/api/rooms/${room}/${suffix}`;
  if (session.host) return `${session.host}/api/collab/rooms/${room}/${suffix}`;
  throw new ProtocolFailure("This session has no relay or host address.");
}

export interface RoomSnapshotV1 {
  readonly room: CollabRoomV1;
  readonly members: readonly CollabMemberV1[];
  readonly latestSeq: number;
  readonly hostStatus: CollabHostStatusV1;
  readonly events: readonly CollabSyncEventV1[];
  readonly hasMore: boolean;
}

type FetchLike = typeof fetch;

const SAFE_INIT = {
  credentials: "omit",
  redirect: "error",
  referrerPolicy: "no-referrer",
} as const;

async function errorCode(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as {
      error?: { code?: unknown };
    } | null;
    const code = body?.error?.code;
    return typeof code === "string" ? code : "error";
  } catch {
    return "error";
  }
}

async function relayJson(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  server: "relay" | "host" = "relay",
): Promise<unknown> {
  const response = await fetchImpl(url, { ...SAFE_INIT, ...init });
  if (response.status === 401) throw new SessionRevokedError();
  if (!response.ok) {
    const code = await errorCode(response);
    throw new RelayHttpError(
      response.status,
      code,
      code === "host_paused"
        ? "The host has paused live collaboration. Try again when they resume."
        : `The ${server} answered ${response.status} (${code}).`,
    );
  }
  return response.json();
}

function authHeaders(
  session: GuestSession,
  extra?: Record<string, string>,
): Record<string, string> {
  return { Authorization: `Bearer ${session.sessionToken}`, ...extra };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseMember(value: unknown): CollabMemberV1 {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.displayName !== "string" ||
    (value.kind !== "owner" && value.kind !== "collaborator") ||
    !isCollabRole(value.role) ||
    typeof value.joinedAt !== "string"
  ) {
    throw new ProtocolFailure("The relay sent an invalid member record.");
  }
  return value as unknown as CollabMemberV1;
}

/** Validates a relay snapshot; anything unexpected fails closed. */
export function parseSnapshot(value: unknown): RoomSnapshotV1 {
  if (!isRecord(value)) throw new ProtocolFailure("Invalid sync response.");
  try {
    assertCollabRoom(value.room);
    if (!Array.isArray(value.events)) throw new Error("events");
    for (const event of value.events) assertCollabSyncEvent(event);
  } catch (error) {
    throw new ProtocolFailure(
      error instanceof Error ? error.message : "Invalid sync response.",
    );
  }
  if (
    !Array.isArray(value.members) ||
    typeof value.latestSeq !== "number" ||
    !Number.isSafeInteger(value.latestSeq) ||
    !isCollabHostStatus(value.hostStatus) ||
    typeof value.hasMore !== "boolean"
  ) {
    throw new ProtocolFailure("Invalid sync response.");
  }
  return {
    room: value.room as CollabRoomV1,
    members: value.members.map(parseMember),
    latestSeq: value.latestSeq,
    hostStatus: value.hostStatus,
    events: value.events as CollabSyncEventV1[],
    hasMore: value.hasMore,
  };
}

export interface JoinInput {
  /** Cloud/Hybrid relay. When present the join goes through it. */
  readonly relay?: string;
  /** PC-Hosted bridge. Used for the join only when there is no `relay`. */
  readonly host?: string;
  readonly room?: string;
  readonly token: string;
  readonly displayName: string;
}

export interface JoinResult {
  readonly session: GuestSession;
  readonly snapshot: RoomSnapshotV1;
}

export function cleanDisplayName(raw: string): string {
  const name = raw.replace(/\s+/g, " ").trim();
  if (name.length === 0 || name.length > 80) {
    throw new InviteParseError("Enter a display name (1-80 characters).");
  }
  return name;
}

/**
 * Exchanges the one-time invite token for a room session. With a `relay` the
 * join goes through the relay (Cloud/Hybrid); with only a `host` it goes
 * straight to the PC-Hosted live bridge.
 */
export async function joinInvite(
  input: JoinInput,
  fetchImpl: FetchLike,
): Promise<JoinResult> {
  const displayName = cleanDisplayName(input.displayName);
  if (!input.relay && !input.host) {
    throw new InviteParseError(
      "This invite has no relay or host address to connect to.",
    );
  }
  const raw = input.relay
    ? await relayJson(fetchImpl, `${input.relay}/api/invites/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ inviteToken: input.token, displayName }),
      })
    : await relayJson(
        fetchImpl,
        `${input.host}/api/collab/join`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            inviteToken: input.token,
            displayName,
            ...(input.room ? { roomId: input.room } : {}),
          }),
        },
        "host",
      );
  if (
    !isRecord(raw) ||
    typeof raw.sessionToken !== "string" ||
    typeof raw.expiresAt !== "string"
  ) {
    throw new ProtocolFailure("Invalid join response.");
  }
  const snapshot = parseSnapshot(raw.snapshot);
  if (input.room !== undefined && input.room !== snapshot.room.id) {
    throw new ProtocolFailure("The invite does not match the room it opened.");
  }
  const session: GuestSession = {
    ...(input.relay ? { relay: input.relay } : {}),
    ...(input.host ? { host: input.host } : {}),
    roomId: snapshot.room.id,
    sessionToken: raw.sessionToken,
    member: parseMember(raw.member),
    expiresAt: raw.expiresAt,
  };
  return { session, snapshot };
}

export async function fetchSnapshot(
  session: GuestSession,
  sinceSeq: number,
  fetchImpl: FetchLike,
): Promise<RoomSnapshotV1> {
  const url = roomEndpoint(session, `sync?sinceSeq=${sinceSeq}`);
  return parseSnapshot(
    await relayJson(
      fetchImpl,
      url,
      { headers: authHeaders(session) },
      sessionTransport(session),
    ),
  );
}

/** Guards: the guest's API key must never appear in anything sent to the room. */
export function assertNoSecretInPayload(
  body: unknown,
  secret: string | null | undefined,
): void {
  if (!secret) return;
  if (JSON.stringify(body).includes(secret)) throw new KeyLeakError();
}

export interface PostEventInput {
  readonly classification: "public" | "internal";
  readonly payload: CollabSyncPayloadV1;
  readonly modelLabel?: string;
  readonly costUsd?: number;
  /** The guest's own API key, only used to prove it is not in the payload. */
  readonly guestKey?: string | null;
}

/** The PC-Hosted bridge only accepts chat messages as room events. */
export class BridgeUnsupportedError extends Error {
  constructor(what: string) {
    super(
      `${what} needs a Cloud Relay room. This link connects straight to the host PC, which only accepts chat messages from guests.`,
    );
    this.name = "BridgeUnsupportedError";
  }
}

export async function postRoomEvent(
  session: GuestSession,
  input: PostEventInput,
  fetchImpl: FetchLike,
): Promise<CollabSyncEventV1> {
  assertCanPost(session.member.role);
  const transport = sessionTransport(session);
  if (transport === "host" && input.payload.type !== "message.posted") {
    throw new BridgeUnsupportedError(
      input.payload.type === "proposal.created"
        ? "Proposing a command"
        : "This action",
    );
  }
  const body = {
    classification: input.classification,
    payload: input.payload,
    ...(input.modelLabel ? { modelLabel: input.modelLabel } : {}),
    ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
  };
  assertNoSecretInPayload(body, input.guestKey);
  const raw = await relayJson(
    fetchImpl,
    roomEndpoint(session, "events"),
    {
      method: "POST",
      headers: authHeaders(session, { "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    },
    transport,
  );
  if (!isRecord(raw)) throw new ProtocolFailure("Invalid post response.");
  try {
    assertCollabSyncEvent(raw.event);
  } catch (error) {
    throw new ProtocolFailure(
      error instanceof Error ? error.message : "Invalid post response.",
    );
  }
  return raw.event as CollabSyncEventV1;
}

export interface HostToolResult {
  readonly status: "ok" | "error" | "pending_approval";
  readonly proposalId?: string;
  readonly output?: string;
  readonly error?: string;
}

/**
 * Asks the PC-Hosted bridge to run one project tool (`POST .../tools`). The
 * host decides: reads and safe edits run, anything consequential queues for
 * the host's one-click approval. Only available on PC-Hosted links.
 */
export async function postHostTool(
  session: GuestSession,
  request: {
    readonly tool: string;
    readonly arguments?: Record<string, unknown>;
    readonly idempotencyKey?: string;
    readonly guestKey?: string | null;
  },
  fetchImpl: FetchLike,
): Promise<HostToolResult> {
  assertCanPost(session.member.role);
  if (sessionTransport(session) !== "host") {
    throw new BridgeUnsupportedError("Running host tools");
  }
  const body = {
    tool: request.tool,
    ...(request.arguments ? { arguments: request.arguments } : {}),
    ...(request.idempotencyKey
      ? { idempotencyKey: request.idempotencyKey }
      : {}),
  };
  assertNoSecretInPayload(body, request.guestKey);
  // 202 (queued) and 403 (denied) carry a structured body, so read it directly.
  const response = await fetchImpl(roomEndpoint(session, "tools"), {
    ...SAFE_INIT,
    method: "POST",
    headers: authHeaders(session, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (response.status === 401) throw new SessionRevokedError();
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new ProtocolFailure("Invalid tool response.");
  }
  if (
    !isRecord(raw) ||
    (raw.status !== "ok" &&
      raw.status !== "error" &&
      raw.status !== "pending_approval")
  ) {
    throw new ProtocolFailure("Invalid tool response.");
  }
  return {
    status: raw.status,
    ...(typeof raw.proposalId === "string"
      ? { proposalId: raw.proposalId }
      : {}),
    ...(typeof raw.output === "string" ? { output: raw.output } : {}),
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  };
}

// --- Session storage (session token only; never an API key) ------------------

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const SESSION_STORAGE_KEY = "teyrin.collab.session.v1";

export class SessionStore {
  constructor(private readonly storage: StorageLike | null) {}

  save(session: GuestSession): void {
    try {
      this.storage?.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    } catch {
      // Session simply will not survive a reload.
    }
  }

  load(now: number = Date.now()): GuestSession | null {
    try {
      const raw = this.storage?.getItem(SESSION_STORAGE_KEY);
      if (!raw) return null;
      const value: unknown = JSON.parse(raw);
      if (
        !isRecord(value) ||
        (typeof value.relay !== "string" && typeof value.host !== "string") ||
        typeof value.roomId !== "string" ||
        typeof value.sessionToken !== "string" ||
        typeof value.expiresAt !== "string"
      ) {
        this.clear();
        return null;
      }
      if (Date.parse(value.expiresAt) <= now) {
        this.clear();
        return null;
      }
      const relay =
        typeof value.relay === "string"
          ? normalizeEndpoint(value.relay, "Relay address")
          : undefined;
      const host =
        typeof value.host === "string"
          ? normalizeEndpoint(value.host, "Host address")
          : undefined;
      return {
        ...(relay ? { relay } : {}),
        ...(host ? { host } : {}),
        roomId: value.roomId,
        sessionToken: value.sessionToken,
        member: parseMember(value.member),
        expiresAt: value.expiresAt,
      };
    } catch {
      this.clear();
      return null;
    }
  }

  clear(): void {
    try {
      this.storage?.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // nothing to clear
    }
  }
}

// --- Room state reducer ------------------------------------------------------

export interface SharedMessage {
  readonly seq: number;
  readonly id: string;
  readonly text: string;
  readonly author: CollabAuthorV1;
  readonly timestamp: string;
  readonly replyToId?: string;
}

export interface SharedFile {
  readonly seq: number;
  readonly fileId: string;
  readonly path: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly text?: string;
  readonly author: CollabAuthorV1;
}

export interface SharedArtifact {
  readonly seq: number;
  readonly artifactId: string;
  readonly title: string;
  readonly kind: string;
  readonly content: string;
  readonly author: CollabAuthorV1;
}

export interface SharedDiff {
  readonly seq: number;
  readonly path: string;
  readonly unifiedDiff: string;
  readonly checkpointId?: string;
  readonly author: CollabAuthorV1;
}

export interface TerminalChunk {
  readonly seq: number;
  readonly stream: "stdout" | "stderr";
  readonly text: string;
}

export interface TerminalRun {
  readonly runId: string;
  readonly chunks: readonly TerminalChunk[];
  readonly chars: number;
  readonly truncated: boolean;
  readonly stopped: boolean;
}

export interface ProposalEntry {
  readonly proposal: CollabApprovalProposalV1;
  readonly status: CollabProposalStatusV1;
  readonly resolvedBy?: CollabAuthorV1;
}

export interface StopNotice {
  readonly seq: number;
  readonly runId?: string;
  readonly reason: string;
  readonly author: CollabAuthorV1;
}

export interface RoomState {
  readonly roomId: string | null;
  readonly room: CollabRoomV1 | null;
  readonly members: readonly CollabMemberV1[];
  readonly lastSeq: number;
  /** Set when an event arrived out of order; the client must re-sync. */
  readonly needsResync: boolean;
  readonly hostStatus: CollabHostStatusV1;
  readonly messages: readonly SharedMessage[];
  readonly files: readonly SharedFile[];
  readonly artifacts: readonly SharedArtifact[];
  readonly diffs: readonly SharedDiff[];
  readonly terminals: readonly TerminalRun[];
  readonly proposals: readonly ProposalEntry[];
  readonly stops: readonly StopNotice[];
}

export const TERMINAL_CHAR_CAP = 200_000;
export const TERMINAL_RUN_CAP = 20;

export function emptyRoomState(): RoomState {
  return {
    roomId: null,
    room: null,
    members: [],
    lastSeq: 0,
    needsResync: false,
    hostStatus: "offline",
    messages: [],
    files: [],
    artifacts: [],
    diffs: [],
    terminals: [],
    proposals: [],
    stops: [],
  };
}

function upsert<T>(
  list: readonly T[],
  match: (item: T) => boolean,
  item: T,
): readonly T[] {
  const index = list.findIndex(match);
  if (index === -1) return [...list, item];
  const next = list.slice();
  next[index] = item;
  return next;
}

function appendTerminal(
  runs: readonly TerminalRun[],
  runId: string,
  chunk: TerminalChunk,
): readonly TerminalRun[] {
  const existing = runs.find((run) => run.runId === runId);
  let chunks = [...(existing?.chunks ?? []), chunk];
  let chars = (existing?.chars ?? 0) + chunk.text.length;
  let truncated = existing?.truncated ?? false;
  while (chars > TERMINAL_CHAR_CAP && chunks.length > 1) {
    const [dropped, ...rest] = chunks;
    chars -= dropped?.text.length ?? 0;
    chunks = rest;
    truncated = true;
  }
  const updated: TerminalRun = {
    runId,
    chunks,
    chars,
    truncated,
    stopped: existing?.stopped ?? false,
  };
  const next = upsert(runs, (run) => run.runId === runId, updated);
  return next.length > TERMINAL_RUN_CAP
    ? next.slice(next.length - TERMINAL_RUN_CAP)
    : next;
}

/**
 * Applies one event. Strictly monotonic: duplicates (seq <= lastSeq) are
 * ignored, a gap flags `needsResync` without applying anything, and events for
 * a different room are dropped.
 */
export function reduceEvent(
  state: RoomState,
  event: CollabSyncEventV1,
): RoomState {
  if (state.roomId !== null && event.roomId !== state.roomId) return state;
  if (event.seq <= state.lastSeq) return state;
  if (event.seq !== state.lastSeq + 1) {
    return state.needsResync ? state : { ...state, needsResync: true };
  }
  const base: RoomState = {
    ...state,
    roomId: state.roomId ?? event.roomId,
    lastSeq: event.seq,
    needsResync: false,
  };
  const { author, seq, payload } = event;
  switch (payload.type) {
    case "message.posted":
      if (base.messages.some((m) => m.id === payload.messageId)) return base;
      return {
        ...base,
        messages: [
          ...base.messages,
          {
            seq,
            id: payload.messageId,
            text: payload.text,
            author,
            timestamp: event.timestamp,
            ...(payload.replyToId ? { replyToId: payload.replyToId } : {}),
          },
        ],
      };
    case "file.shared":
      return {
        ...base,
        files: upsert(base.files, (f) => f.fileId === payload.fileId, {
          seq,
          fileId: payload.fileId,
          path: payload.path,
          mediaType: payload.mediaType,
          sizeBytes: payload.sizeBytes,
          sha256: payload.sha256,
          ...(payload.text !== undefined ? { text: payload.text } : {}),
          author,
        }),
      };
    case "artifact.shared":
      return {
        ...base,
        artifacts: upsert(
          base.artifacts,
          (a) => a.artifactId === payload.artifactId,
          {
            seq,
            artifactId: payload.artifactId,
            title: payload.title,
            kind: payload.kind,
            content: payload.content,
            author,
          },
        ),
      };
    case "code.diff_updated":
      return {
        ...base,
        diffs: upsert(base.diffs, (d) => d.path === payload.path, {
          seq,
          path: payload.path,
          unifiedDiff: payload.unifiedDiff,
          ...(payload.checkpointId
            ? { checkpointId: payload.checkpointId }
            : {}),
          author,
        }),
      };
    case "terminal.chunk":
      return {
        ...base,
        terminals: appendTerminal(base.terminals, payload.runId, {
          seq,
          stream: payload.stream,
          text: payload.text,
        }),
      };
    case "proposal.created":
      return {
        ...base,
        proposals: upsert(
          base.proposals,
          (p) => p.proposal.id === payload.proposal.id,
          { proposal: payload.proposal, status: payload.proposal.status },
        ),
      };
    case "proposal.resolved":
      return {
        ...base,
        proposals: base.proposals.map((entry) =>
          entry.proposal.id === payload.proposalId
            ? { ...entry, status: payload.status, resolvedBy: author }
            : entry,
        ),
      };
    case "host.status_changed":
      return { ...base, hostStatus: payload.status };
    case "run.stopped":
      return {
        ...base,
        terminals: payload.runId
          ? base.terminals.map((run) =>
              run.runId === payload.runId ? { ...run, stopped: true } : run,
            )
          : base.terminals.map((run) => ({ ...run, stopped: true })),
        stops: [
          ...base.stops,
          {
            seq,
            ...(payload.runId ? { runId: payload.runId } : {}),
            reason: payload.reason,
            author,
          },
        ],
      };
  }
}

export function applySnapshot(
  state: RoomState,
  snapshot: RoomSnapshotV1,
): RoomState {
  let next: RoomState = {
    ...state,
    roomId: snapshot.room.id,
    room: snapshot.room,
    members: snapshot.members,
    hostStatus: state.lastSeq === 0 ? snapshot.hostStatus : state.hostStatus,
  };
  for (const event of snapshot.events) next = reduceEvent(next, event);
  if (next.lastSeq >= snapshot.latestSeq) {
    next = { ...next, hostStatus: snapshot.hostStatus };
  }
  return next;
}

/** Terminal runs that have output and have not been stopped. */
export function openRuns(state: RoomState): readonly TerminalRun[] {
  return state.terminals.filter((run) => !run.stopped);
}

export function proposalStatusLabel(status: CollabProposalStatusV1): string {
  switch (status) {
    case "pending":
      return "Waiting for host approval";
    case "approved":
      return "Approved";
    case "denied":
      return "Denied";
    case "executed":
      return "Approved and executed";
  }
}

// --- Live status pill ------------------------------------------------------

export type StatusPillLabel =
  "Cloud Sync" | "PC Live Online" | "PC Live Paused" | "PC Live Offline";

export interface StatusPill {
  readonly label: StatusPillLabel;
  readonly tone: "neutral" | "success" | "warning" | "danger";
  readonly detail: string;
}

export interface StatusPillInput {
  readonly hostingMode: CollabHostingModeV1;
  readonly hostStatus: CollabHostStatusV1;
  readonly hasHostLink: boolean;
  /** `null` while unknown (not probed yet). */
  readonly bridgeReachable: boolean | null;
}

export function computeStatusPill(input: StatusPillInput): StatusPill {
  const wantsLive = input.hostingMode !== "cloud" || input.hasHostLink;
  if (!wantsLive) {
    return {
      label: "Cloud Sync",
      tone: "neutral",
      detail:
        "Chats, files and artifacts sync through the relay. The host PC does not need to be on.",
    };
  }
  if (input.hostStatus === "paused") {
    return {
      label: "PC Live Paused",
      tone: "warning",
      detail:
        "The host paused live co-building. Chat and files keep syncing through Cloud Sync.",
    };
  }
  if (input.hostStatus === "offline") {
    return {
      label: "PC Live Offline",
      tone: "danger",
      detail:
        "The host PC is offline. Chat and files stay available through Cloud Sync.",
    };
  }
  if (input.hasHostLink && input.bridgeReachable === false) {
    return {
      label: "PC Live Offline",
      tone: "danger",
      detail:
        "The host says it is online but its live bridge cannot be reached. Cloud Sync still works.",
    };
  }
  return {
    label: "PC Live Online",
    tone: "success",
    detail:
      "The host PC is online. Live code, terminal and proposals are active.",
  };
}

/**
 * Reachability probe for the host's live bridge. It sends NO credentials: the
 * link's host address is untrusted input, so the relay session token is never
 * sent to it. `no-cors` means any answer, even an error page, counts as
 * reachable.
 */
export async function probeLiveBridge(
  host: string,
  fetchImpl: FetchLike,
  timeoutMs = 4000,
): Promise<boolean> {
  try {
    await fetchImpl(`${host}/healthz`, {
      mode: "no-cors",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return true;
  } catch {
    return false;
  }
}

// --- SSE parsing -------------------------------------------------------------

export interface SseFrame {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
}

export function createSseParser(onFrame: (frame: SseFrame) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let buffer = "";
  let id: string | undefined;
  let event = "message";
  let data: string[] = [];

  const dispatch = () => {
    if (data.length > 0) {
      onFrame({
        ...(id !== undefined ? { id } : {}),
        event,
        data: data.join("\n"),
      });
    }
    event = "message";
    data = [];
  };

  const handleLine = (line: string) => {
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id") id = value;
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    },
    flush() {
      if (buffer !== "") handleLine(buffer);
      buffer = "";
      dispatch();
    },
  };
}

// --- Connection loop -------------------------------------------------------

export type LinkState = "connecting" | "live" | "reconnecting";

export interface CollabConnectionOptions {
  readonly session: GuestSession;
  readonly fetchImpl: FetchLike;
  /** The reducer's last applied seq; read at the start of each (re)connect. */
  readonly getLastSeq: () => number;
  readonly onSnapshot: (snapshot: RoomSnapshotV1) => void;
  readonly onEvent: (event: CollabSyncEventV1) => void;
  readonly onLink: (link: LinkState) => void;
  /** Called once on 401. The connection stops and never retries. */
  readonly onRevoked: () => void;
  /** Called once on an invalid or unexpected relay response. Never retried. */
  readonly onFatal: (message: string) => void;
  readonly pollIntervalMs?: number;
  readonly maxBackoffMs?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

class GapError extends Error {}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * Keeps one guest session in sync: catch up with `sinceSeq`, then stream
 * `/events` over SSE (falling back to polling), reconnecting with back-off.
 * Fails closed: a 401 stops everything immediately.
 */
export class CollabConnection {
  private readonly abort = new AbortController();
  private cursor = 0;
  private finished = false;

  constructor(private readonly options: CollabConnectionOptions) {}

  start(): Promise<void> {
    return this.run();
  }

  stop(): void {
    this.abort.abort();
  }

  private get stopped(): boolean {
    return this.abort.signal.aborted || this.finished;
  }

  private async run(): Promise<void> {
    const { options } = this;
    const sleep = options.sleep ?? defaultSleep;
    const maxBackoff = options.maxBackoffMs ?? 15_000;
    let backoff = 1000;
    options.onLink("connecting");
    while (!this.stopped) {
      try {
        this.cursor = Math.max(this.cursor, options.getLastSeq());
        await this.catchUp();
        if (this.stopped) break;
        options.onLink("live");
        const streamed = await this.stream();
        if (streamed) backoff = 1000;
      } catch (error) {
        if (this.abort.signal.aborted) break;
        if (error instanceof SessionRevokedError) {
          this.finished = true;
          options.onRevoked();
          return;
        }
        if (error instanceof ProtocolFailure) {
          this.finished = true;
          options.onFatal(error.message);
          return;
        }
        options.onLink("reconnecting");
      }
      if (this.stopped) break;
      await sleep(backoff, this.abort.signal);
      backoff = Math.min(backoff * 2, maxBackoff);
    }
  }

  private async catchUp(): Promise<void> {
    const { options } = this;
    for (;;) {
      const snapshot = await fetchSnapshot(
        options.session,
        this.cursor,
        options.fetchImpl,
      );
      const last = snapshot.events.at(-1);
      // A busy room forgets its oldest events, so the first one may have moved
      // on. After that, none may be missing.
      let expected = Math.max(
        this.cursor + 1,
        snapshot.events[0]?.seq ?? this.cursor + 1,
      );
      for (const event of snapshot.events) {
        if (event.seq !== expected) {
          throw new ProtocolFailure(
            `The relay sent seq ${event.seq} but ${expected} was expected.`,
          );
        }
        expected += 1;
      }
      options.onSnapshot(snapshot);
      if (last) this.cursor = last.seq;
      if (!snapshot.hasMore || !last) return;
    }
  }

  /** Returns true when a live stream was opened (so back-off can reset). */
  private async stream(): Promise<boolean> {
    const { options } = this;
    const url = roomEndpoint(options.session, `events?sinceSeq=${this.cursor}`);
    const response = await options.fetchImpl(url, {
      ...SAFE_INIT,
      headers: authHeaders(options.session, { Accept: "text/event-stream" }),
      signal: this.abort.signal,
    });
    if (response.status === 401) throw new SessionRevokedError();
    if (!response.ok) {
      throw new RelayHttpError(response.status, "stream", "Stream refused.");
    }
    if (!response.body) {
      // No streaming support: poll instead.
      const sleep = options.sleep ?? defaultSleep;
      await sleep(options.pollIntervalMs ?? 5000, this.abort.signal);
      return false;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let failure: unknown;
    const parser = createSseParser((frame) => {
      if (failure !== undefined || frame.event !== "sync") return;
      try {
        const parsed: unknown = JSON.parse(frame.data);
        assertCollabSyncEvent(parsed);
        const event = parsed as CollabSyncEventV1;
        if (event.seq <= this.cursor) return;
        if (event.seq !== this.cursor + 1) throw new GapError();
        this.cursor = event.seq;
        options.onEvent(event);
      } catch (error) {
        failure =
          error instanceof GapError
            ? error
            : new ProtocolFailure("The relay sent an invalid event.");
      }
    });
    try {
      while (!this.stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
        if (failure !== undefined) break;
      }
      parser.flush();
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    if (failure !== undefined) throw failure;
    return true;
  }
}

// --- Proposals & digests -----------------------------------------------------

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

/** Browser-safe twin of the protocol's `computeCollabPayloadDigest`. */
export async function computePayloadDigest(payload: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalize(payload)));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function selfAuthor(session: GuestSession): CollabAuthorV1 {
  return {
    id: session.member.id,
    displayName: session.member.displayName,
    kind: "collaborator",
    role: session.member.role,
  };
}

/**
 * Builds a pending "run this command in the host sandbox" proposal. The host
 * decides; nothing runs until the host approves it.
 */
export async function buildCommandProposal(
  session: GuestSession,
  command: string,
): Promise<CollabSyncPayloadV1> {
  const text = command.trim();
  if (text.length === 0 || text.length > 4000) {
    throw new InviteParseError("Enter a command (up to 4000 characters).");
  }
  const target = "project sandbox";
  const preview = { kind: "command", text } as const;
  const payloadDigest = await computePayloadDigest({
    actionKind: "sandbox.command",
    target,
    preview,
  });
  return {
    type: "proposal.created",
    proposal: {
      version: 1,
      id: `prop_${globalThis.crypto.randomUUID()}`,
      roomId: session.roomId,
      idempotencyKey: `idem_${globalThis.crypto.randomUUID()}`,
      payloadDigest,
      actor: selfAuthor(session),
      actionKind: "sandbox.command",
      target,
      preview,
      status: "pending",
      createdAt: new Date().toISOString(),
    },
  };
}

export function newMessagePayload(text: string): CollabSyncPayloadV1 {
  return {
    type: "message.posted",
    messageId: `msg_${globalThis.crypto.randomUUID()}`,
    text,
  };
}
