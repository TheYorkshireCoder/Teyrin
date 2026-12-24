import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import {
  COLLAB_PROTOCOL_VERSION,
  CollabProtocolError,
  assertCollabResourceGrants,
  assertCollabSyncEvent,
  assertCollabSyncPayload,
  hashInviteToken,
  isCollabHostStatus,
  isCollabRole,
  isShareableClassification,
  COLLAB_HOSTING_MODES,
  type CollabAuthorV1,
  type CollabHostingModeV1,
  type CollabInviteV1,
  type CollabMemberV1,
  type CollabProjectResourceGrantsV1,
  type CollabRoleV1,
  type CollabRoomV1,
  type CollabSyncEventV1,
  type CollabSyncPayloadV1,
} from "@teyrin/collab-protocol";
import {
  HttpError,
  errorResponse,
  handleByomChat,
  jsonResponse,
  readJsonBody,
  securityHeaders,
  type ByomProxyOptions,
} from "./byom-proxy.js";

export interface CollabRelayOptions extends ByomProxyOptions {
  /** When set, creating a room requires this value in `X-Relay-Admin-Key`. */
  readonly roomCreationKey?: string;
  readonly now?: () => number;
  /** Seconds between SSE keep-alive comments. Default 25. */
  readonly keepAliveSeconds?: number;
  readonly maxMembersPerRoom?: number;
  /** Rooms held at once. Default 1,000. */
  readonly maxRooms?: number;
  /** Sync events kept per room. Default 20,000. */
  readonly maxEventsPerRoom?: number;
  /** Open event streams per room. Default 50. */
  readonly maxStreamsPerRoom?: number;
  /** Invites (live or revoked) per room. Default 500. */
  readonly maxInvitesPerRoom?: number;
  /** Total bytes of sync events kept per room. Default 64 MB. */
  readonly maxEventBytesPerRoom?: number;
}

export interface CollabRelay {
  /** Web-standard handler: runs on Node 24 and on Cloudflare Workers. */
  fetch(request: Request): Promise<Response>;
  /** Ends every open event stream. */
  dispose(): void;
}

interface SessionRecord {
  readonly roomId: string;
  readonly memberId: string;
  readonly kind: "owner" | "collaborator";
  readonly displayName: string;
  readonly role: CollabRoleV1;
  readonly inviteId?: string;
}

interface Subscriber {
  readonly roomId: string;
  readonly inviteId?: string;
  send(chunk: string): void;
  close(): void;
}

interface RoomRecord {
  room: CollabRoomV1;
  readonly hostTokenHash: string;
  readonly hostAuthor: CollabAuthorV1;
  readonly members: Map<string, CollabMemberV1>;
  readonly invites: Map<string, CollabInviteV1>;
  readonly events: CollabSyncEventV1[];
  eventBytes: number;
  readonly subscribers: Set<Subscriber>;
}

const DAY_SECONDS = 86_400;
const MAX_INVITE_SECONDS = 30 * DAY_SECONDS;
const SYNC_PAGE_LIMIT = 500;
const SENSITIVE_CLASSIFICATIONS = new Set([
  "private",
  "confidential",
  "restricted",
]);
/** Event types a non-host collaborator (editor or above) may post. */
const COLLABORATOR_EVENT_TYPES = new Set<CollabSyncPayloadV1["type"]>([
  "message.posted",
  "file.shared",
  "artifact.shared",
  "code.diff_updated",
  "terminal.chunk",
  "proposal.created",
  "run.stopped",
]);

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function newToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(
    Buffer.from(sha256(a), "hex"),
    Buffer.from(sha256(b), "hex"),
  );
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_request", `${name} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function cleanName(value: unknown, name: string, max: number): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_request", `${name} is required.`);
  }
  // eslint-disable-next-line no-control-regex
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (trimmed.length === 0 || trimmed.length > max) {
    throw new HttpError(
      400,
      "invalid_request",
      `${name} must be 1-${max} characters.`,
    );
  }
  return trimmed;
}

/** Creates the relay. All state is in memory; swap the maps for Durable Objects or R2 on Workers. */
export function createCollabRelay(
  options: CollabRelayOptions = {},
): CollabRelay {
  const now = options.now ?? Date.now;
  const rooms = new Map<string, RoomRecord>();
  /** session token hash -> session */
  const sessions = new Map<string, SessionRecord>();
  /** invite token hash -> invite location */
  const inviteIndex = new Map<string, { roomId: string; inviteId: string }>();
  const maxBody = options.maxBodyBytes ?? 2 * 1024 * 1024;
  // Every collection the relay keeps in memory has a ceiling, so one caller
  // cannot grow it without bound.
  const maxRooms = options.maxRooms ?? 1_000;
  const maxEventsPerRoom = options.maxEventsPerRoom ?? 20_000;
  const maxEventBytesPerRoom = options.maxEventBytesPerRoom ?? 64 * 1024 * 1024;
  const maxStreamsPerRoom = options.maxStreamsPerRoom ?? 50;
  const maxInvitesPerRoom = options.maxInvitesPerRoom ?? 500;
  const encoder = new TextEncoder();
  const timers = new Set<ReturnType<typeof setInterval>>();

  function respond(request: Request, status: number, body: unknown): Response {
    return jsonResponse(request, options, status, body);
  }

  function unauthorized(): HttpError {
    return new HttpError(401, "unauthorized", "Missing or invalid session.");
  }

  function bearer(request: Request): string | null {
    const match = /^Bearer\s+(\S+)$/i.exec(
      request.headers.get("authorization") ?? "",
    );
    return match?.[1] ?? null;
  }

  function sessionIsLive(session: SessionRecord, room: RoomRecord): boolean {
    if (!session.inviteId) return true;
    const invite = room.invites.get(session.inviteId);
    return (
      invite !== undefined &&
      !invite.revoked &&
      Date.parse(invite.expiresAt) > now()
    );
  }

  /** Every request re-checks revocation and expiry, so revoke is instant. */
  function authenticate(
    request: Request,
    roomId?: string,
  ): { session: SessionRecord; room: RoomRecord } {
    const token = bearer(request);
    if (!token) throw unauthorized();
    const session = sessions.get(sha256(token));
    if (!session) throw unauthorized();
    const room = rooms.get(session.roomId);
    if (!room || !sessionIsLive(session, room)) throw unauthorized();
    if (roomId !== undefined && roomId !== session.roomId) {
      throw unauthorized();
    }
    return { session, room };
  }

  function requireHost(session: SessionRecord): void {
    if (session.kind !== "owner") {
      throw new HttpError(403, "forbidden", "Only the host can do this.");
    }
  }

  function authorFor(
    session: SessionRecord,
    room: RoomRecord,
    extra: { modelLabel?: unknown; costUsd?: unknown },
  ): CollabAuthorV1 {
    const base: CollabAuthorV1 =
      session.kind === "owner"
        ? room.hostAuthor
        : {
            id: session.memberId,
            displayName: session.displayName,
            kind: "collaborator",
            role: session.role,
          };
    const author: {
      -readonly [K in keyof CollabAuthorV1]: CollabAuthorV1[K];
    } = { ...base };
    if (extra.modelLabel !== undefined) {
      author.modelLabel = cleanName(extra.modelLabel, "modelLabel", 80);
    }
    if (extra.costUsd !== undefined) {
      if (
        typeof extra.costUsd !== "number" ||
        !Number.isFinite(extra.costUsd) ||
        extra.costUsd < 0
      ) {
        throw new HttpError(400, "invalid_request", "costUsd is invalid.");
      }
      author.costUsd = extra.costUsd;
    }
    return author;
  }

  function appendEvent(
    room: RoomRecord,
    author: CollabAuthorV1,
    classification: "public" | "internal",
    payload: CollabSyncPayloadV1,
  ): CollabSyncEventV1 {
    const event: CollabSyncEventV1 = {
      version: COLLAB_PROTOCOL_VERSION,
      seq: room.events.length + 1,
      roomId: room.room.id,
      timestamp: new Date(now()).toISOString(),
      author,
      classification,
      payload,
    };
    assertCollabSyncEvent(event);
    const frame = sseFrame(event);
    const frameBytes = encoder.encode(frame).byteLength;
    if (
      room.events.length >= maxEventsPerRoom ||
      room.eventBytes + frameBytes > maxEventBytesPerRoom
    ) {
      throw new HttpError(
        507,
        "room_history_full",
        "This room's history is full. Start a new room to continue.",
      );
    }
    room.events.push(event);
    room.eventBytes += frameBytes;
    for (const subscriber of room.subscribers) subscriber.send(frame);
    return event;
  }

  function sseFrame(event: CollabSyncEventV1): string {
    return `id: ${event.seq}\nevent: sync\ndata: ${JSON.stringify(event)}\n\n`;
  }

  function snapshot(room: RoomRecord, sinceSeq: number) {
    const events = room.events.slice(sinceSeq, sinceSeq + SYNC_PAGE_LIMIT);
    return {
      room: room.room,
      members: [...room.members.values()],
      latestSeq: room.events.length,
      hostStatus: room.room.hostStatus,
      events,
      hasMore: sinceSeq + events.length < room.events.length,
    };
  }

  function parseSinceSeq(raw: string | null): number {
    if (raw === null || raw === "") return 0;
    if (!/^\d{1,15}$/.test(raw)) {
      throw new HttpError(
        400,
        "invalid_request",
        "sinceSeq must be an integer.",
      );
    }
    return Number(raw);
  }

  function closeSubscribersForInvite(room: RoomRecord, inviteId: string): void {
    for (const subscriber of [...room.subscribers]) {
      if (subscriber.inviteId === inviteId) subscriber.close();
    }
  }

  // --- Route handlers -------------------------------------------------------

  async function createRoom(request: Request): Promise<Response> {
    if (options.roomCreationKey !== undefined) {
      const supplied = request.headers.get("x-relay-admin-key") ?? "";
      if (!safeEqual(supplied, options.roomCreationKey)) {
        throw unauthorized();
      }
    }
    if (rooms.size >= maxRooms) {
      throw new HttpError(
        503,
        "relay_full",
        "The relay cannot hold more rooms right now.",
      );
    }
    const body = record(await readJsonBody(request, maxBody), "body");
    const name = cleanName(body.name, "name", 120);
    const hostDisplayName = cleanName(
      body.hostDisplayName ?? "Host",
      "hostDisplayName",
      80,
    );
    const hostingMode = (body.hostingMode ?? "cloud") as CollabHostingModeV1;
    if (!COLLAB_HOSTING_MODES.includes(hostingMode)) {
      throw new HttpError(400, "invalid_request", "hostingMode is invalid.");
    }
    let grants: CollabProjectResourceGrantsV1 | undefined;
    if (body.grants !== undefined) {
      try {
        assertCollabResourceGrants(body.grants);
      } catch (error) {
        if (error instanceof CollabProtocolError) {
          throw new HttpError(400, "invalid_grants", error.message);
        }
        throw error;
      }
      grants = body.grants;
    }
    const roomId = `room_${randomUUID()}`;
    const hostAuthor: CollabAuthorV1 = {
      id: `host_${randomUUID()}`,
      displayName: hostDisplayName,
      kind: "owner",
      role: "trusted_collaborator",
    };
    const hostToken = newToken("tyh");
    const createdAt = new Date(now()).toISOString();
    const room: CollabRoomV1 = {
      version: COLLAB_PROTOCOL_VERSION,
      id: roomId,
      name,
      hostingMode,
      hostStatus: hostingMode === "cloud" ? "offline" : "online",
      owner: hostAuthor,
      createdAt,
      ...(grants ? { grants } : {}),
    };
    rooms.set(roomId, {
      room,
      hostTokenHash: sha256(hostToken),
      hostAuthor,
      members: new Map([
        [
          hostAuthor.id,
          {
            id: hostAuthor.id,
            displayName: hostAuthor.displayName,
            kind: "owner",
            role: "trusted_collaborator",
            joinedAt: createdAt,
          },
        ],
      ]),
      invites: new Map(),
      events: [],
      eventBytes: 0,
      subscribers: new Set(),
    });
    sessions.set(sha256(hostToken), {
      roomId,
      memberId: hostAuthor.id,
      kind: "owner",
      displayName: hostAuthor.displayName,
      role: "trusted_collaborator",
    });
    return respond(request, 201, { roomId, hostToken, room });
  }

  async function createInvite(
    request: Request,
    roomId: string,
  ): Promise<Response> {
    const { session, room } = authenticate(request, roomId);
    requireHost(session);
    if (room.invites.size >= maxInvitesPerRoom) {
      // Revoked and expired invites can never admit anyone again (a missing
      // invite reads as not live), so drop them before refusing.
      for (const [id, invite] of room.invites) {
        if (invite.revoked || Date.parse(invite.expiresAt) <= now()) {
          room.invites.delete(id);
          inviteIndex.delete(invite.tokenHash);
        }
      }
    }
    if (room.invites.size >= maxInvitesPerRoom) {
      throw new HttpError(
        429,
        "too_many_invites",
        "This room has too many live invites. Revoke unused ones first.",
      );
    }
    const body = record(await readJsonBody(request, maxBody), "body");
    if (!isCollabRole(body.role)) {
      throw new HttpError(400, "invalid_request", "role is invalid.");
    }
    const seconds = body.expiresInSeconds ?? 7 * DAY_SECONDS;
    if (
      typeof seconds !== "number" ||
      !Number.isInteger(seconds) ||
      seconds < 60 ||
      seconds > MAX_INVITE_SECONDS
    ) {
      throw new HttpError(
        400,
        "invalid_request",
        "expiresInSeconds must be between 60 and 2592000.",
      );
    }
    const inviteToken = newToken("tyi");
    const tokenHash = hashInviteToken(inviteToken);
    const created = now();
    const invite: CollabInviteV1 = {
      version: COLLAB_PROTOCOL_VERSION,
      id: `inv_${randomUUID()}`,
      roomId,
      tokenHash,
      role: body.role,
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + seconds * 1000).toISOString(),
      revoked: false,
    };
    room.invites.set(invite.id, invite);
    inviteIndex.set(tokenHash, { roomId, inviteId: invite.id });
    return respond(request, 201, {
      inviteId: invite.id,
      inviteToken,
      role: invite.role,
      expiresAt: invite.expiresAt,
    });
  }

  function revokeInvite(
    request: Request,
    roomId: string,
    inviteId: string,
  ): Response {
    const { session, room } = authenticate(request, roomId);
    requireHost(session);
    const invite = room.invites.get(inviteId);
    if (!invite) throw new HttpError(404, "not_found", "Unknown invite.");
    if (!invite.revoked) {
      room.invites.set(inviteId, {
        ...invite,
        revoked: true,
        revokedAt: new Date(now()).toISOString(),
      });
    }
    closeSubscribersForInvite(room, inviteId);
    return respond(request, 200, { inviteId, revoked: true });
  }

  async function joinInvite(request: Request): Promise<Response> {
    const body = record(await readJsonBody(request, maxBody), "body");
    const displayName = cleanName(body.displayName, "displayName", 80);
    if (typeof body.inviteToken !== "string" || body.inviteToken.length === 0) {
      throw new HttpError(400, "invalid_request", "inviteToken is required.");
    }
    const location = inviteIndex.get(hashInviteToken(body.inviteToken));
    const room = location ? rooms.get(location.roomId) : undefined;
    const invite = location ? room?.invites.get(location.inviteId) : undefined;
    if (
      !room ||
      !invite ||
      invite.revoked ||
      Date.parse(invite.expiresAt) <= now()
    ) {
      // One generic answer for unknown, revoked and expired tokens.
      throw new HttpError(401, "invalid_invite", "This invite is not valid.");
    }
    if (room.members.size >= (options.maxMembersPerRoom ?? 100)) {
      throw new HttpError(403, "room_full", "This room has no free seats.");
    }
    const member: CollabMemberV1 = {
      id: `mem_${randomUUID()}`,
      displayName,
      kind: "collaborator",
      role: invite.role,
      joinedAt: new Date(now()).toISOString(),
      inviteId: invite.id,
    };
    room.members.set(member.id, member);
    const sessionToken = newToken("tys");
    sessions.set(sha256(sessionToken), {
      roomId: room.room.id,
      memberId: member.id,
      kind: "collaborator",
      displayName,
      role: invite.role,
      inviteId: invite.id,
    });
    return respond(request, 200, {
      sessionToken,
      member,
      expiresAt: invite.expiresAt,
      snapshot: snapshot(room, 0),
    });
  }

  function sync(request: Request, roomId: string, url: URL): Response {
    const { room } = authenticate(request, roomId);
    return respond(
      request,
      200,
      snapshot(room, parseSinceSeq(url.searchParams.get("sinceSeq"))),
    );
  }

  function streamEvents(request: Request, roomId: string, url: URL): Response {
    const { session, room } = authenticate(request, roomId);
    if (room.subscribers.size >= maxStreamsPerRoom) {
      throw new HttpError(
        429,
        "too_many_streams",
        "Too many open connections to this room.",
      );
    }
    const since = parseSinceSeq(
      url.searchParams.get("sinceSeq") ?? request.headers.get("last-event-id"),
    );
    let subscriber: Subscriber | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = (controller?: ReadableStreamDefaultController<Uint8Array>) => {
      if (subscriber) room.subscribers.delete(subscriber);
      subscriber = undefined;
      if (timer) {
        clearInterval(timer);
        timers.delete(timer);
        timer = undefined;
      }
      try {
        controller?.close();
      } catch {
        // already closed
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (chunk: string) => {
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            stop();
          }
        };
        write("retry: 3000\n: connected\n\n");
        for (const event of room.events.slice(since)) write(sseFrame(event));
        subscriber = {
          roomId,
          ...(session.inviteId ? { inviteId: session.inviteId } : {}),
          send: write,
          close: () => stop(controller),
        };
        room.subscribers.add(subscriber);
        timer = setInterval(
          () => {
            if (!sessionIsLive(session, room)) stop(controller);
            else write(": keep-alive\n\n");
          },
          (options.keepAliveSeconds ?? 25) * 1000,
        );
        timer.unref?.();
        timers.add(timer);
      },
      cancel() {
        stop();
      },
    });
    const headers = securityHeaders(request, options);
    headers.set("Content-Type", "text/event-stream; charset=utf-8");
    headers.set("Cache-Control", "no-store, no-transform");
    return new Response(stream, { status: 200, headers });
  }

  async function postEvent(
    request: Request,
    roomId: string,
  ): Promise<Response> {
    const { session, room } = authenticate(request, roomId);
    if (session.kind !== "owner" && session.role === "viewer") {
      throw new HttpError(403, "forbidden", "Viewers cannot post to the room.");
    }
    const body = record(await readJsonBody(request, maxBody), "body");
    const classification = body.classification;
    if (!isShareableClassification(classification)) {
      if (
        typeof classification === "string" &&
        SENSITIVE_CLASSIFICATIONS.has(classification)
      ) {
        throw new HttpError(
          403,
          "classification_blocked",
          "Private or restricted content cannot enter a shared room.",
        );
      }
      throw new HttpError(
        400,
        "invalid_request",
        "classification must be public or internal.",
      );
    }
    try {
      assertCollabSyncPayload(body.payload);
    } catch (error) {
      if (error instanceof CollabProtocolError) {
        throw new HttpError(400, "invalid_event", error.message);
      }
      throw error;
    }
    const payload = body.payload;
    if (session.kind !== "owner") {
      if (!COLLABORATOR_EVENT_TYPES.has(payload.type)) {
        throw new HttpError(
          403,
          "forbidden",
          "Only the host can post this event type.",
        );
      }
      if (payload.type === "proposal.created") {
        const proposal = payload.proposal;
        if (
          proposal.status !== "pending" ||
          proposal.roomId !== roomId ||
          proposal.actor.id !== session.memberId ||
          proposal.resolvedAt !== undefined ||
          proposal.resolvedBy !== undefined
        ) {
          throw new HttpError(
            403,
            "forbidden",
            "Proposals must be pending and attributed to you.",
          );
        }
      }
    }
    if (payload.type === "host.status_changed") {
      room.room = { ...room.room, hostStatus: payload.status };
    }
    const event = appendEvent(
      room,
      authorFor(session, room, body),
      classification,
      payload,
    );
    return respond(request, 201, { seq: event.seq, event });
  }

  async function hostStatus(
    request: Request,
    roomId: string,
  ): Promise<Response> {
    const { session, room } = authenticate(request, roomId);
    requireHost(session);
    const body = record(await readJsonBody(request, maxBody), "body");
    if (!isCollabHostStatus(body.status)) {
      throw new HttpError(400, "invalid_request", "status is invalid.");
    }
    room.room = { ...room.room, hostStatus: body.status };
    const event = appendEvent(room, room.hostAuthor, "internal", {
      type: "host.status_changed",
      status: body.status,
    });
    return respond(request, 200, { hostStatus: body.status, seq: event.seq });
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: securityHeaders(request, options),
      });
    }
    if (method === "GET" && path === "/healthz") {
      return respond(request, 200, { ok: true });
    }
    if (method === "POST" && path === "/api/rooms") return createRoom(request);
    if (method === "POST" && path === "/api/invites/join") {
      return joinInvite(request);
    }
    if (method === "POST" && path === "/api/byom/chat") {
      authenticate(request);
      return handleByomChat(request, options);
    }

    const roomMatch = /^\/api\/rooms\/([^/]+)\/(.+)$/.exec(path);
    if (roomMatch) {
      const roomId = decodeURIComponent(roomMatch[1] ?? "");
      const rest = roomMatch[2] ?? "";
      if (method === "POST" && rest === "invites") {
        return createInvite(request, roomId);
      }
      const revoke = /^invites\/([^/]+)\/revoke$/.exec(rest);
      if (method === "POST" && revoke) {
        return revokeInvite(
          request,
          roomId,
          decodeURIComponent(revoke[1] ?? ""),
        );
      }
      if (method === "GET" && rest === "sync")
        return sync(request, roomId, url);
      if (method === "GET" && rest === "events") {
        return streamEvents(request, roomId, url);
      }
      if (method === "POST" && rest === "events") {
        return postEvent(request, roomId);
      }
      if (method === "POST" && rest === "host-status") {
        return hostStatus(request, roomId);
      }
    }
    throw new HttpError(404, "not_found", "Unknown endpoint.");
  }

  return {
    async fetch(request: Request): Promise<Response> {
      try {
        return await route(request);
      } catch (error) {
        if (error instanceof HttpError) {
          return errorResponse(request, options, error);
        }
        return errorResponse(
          request,
          options,
          new HttpError(500, "internal_error", "Unexpected relay error."),
        );
      }
    },
    dispose(): void {
      for (const room of rooms.values()) {
        for (const subscriber of [...room.subscribers]) subscriber.close();
      }
      for (const timer of timers) clearInterval(timer);
      timers.clear();
    },
  };
}

// --- Node 24 adapter ---------------------------------------------------------

function toWebRequest(
  req: IncomingMessage,
  controller: AbortController,
): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  const method = req.method ?? "GET";
  const url = `http://${req.headers.host ?? "relay.local"}${req.url ?? "/"}`;
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers,
    signal: controller.signal,
  };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req) as unknown as ReadableStream;
    init.duplex = "half";
  }
  return new Request(url, init);
}

async function writeWebResponse(
  res: ServerResponse,
  response: Response,
): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  res.on("close", () => {
    void reader.cancel().catch(() => undefined);
  });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) {
        await new Promise<void>((resolve) => res.once("drain", resolve));
      }
    }
  } catch {
    // client went away or stream was closed by revoke
  }
  res.end();
}

export interface StartedCollabRelayServer {
  readonly server: Server;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

export async function startCollabRelayServer(
  options: CollabRelayOptions & { port?: number; host?: string } = {},
): Promise<StartedCollabRelayServer> {
  const relay = createCollabRelay(options);
  const server = createServer((req, res) => {
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    relay
      .fetch(toWebRequest(req, controller))
      .then((response) => writeWebResponse(res, response))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
  });
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        relay.dispose();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
