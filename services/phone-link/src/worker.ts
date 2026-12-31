import { isLinkId } from "@teyrin/companion-protocol/link";
import { DurableObject } from "cloudflare:workers";

import { MAX_REPORT_BYTES, readReport, reportEmail } from "./report.js";
import {
  CLOSE_COMPUTER_OFFLINE,
  CLOSE_DAILY_LIMIT,
  CLOSE_NORMAL,
  CLOSE_TOO_MANY,
  LinkRoom,
  type RoomSocket,
  type RoomSocketState,
  type RoomUsage,
} from "./room.js";

interface Env {
  readonly CONNECTS: RateLimit;
  readonly REPORT_EMAIL: SendEmail;
  /** Where reports go. A secret, so the address isn't in the repository. */
  readonly REPORT_TO?: string;
  readonly REPORTS: RateLimit;
  readonly ROOMS: DurableObjectNamespace<PhoneLinkRoom>;
  /** Only for trying it on this computer. */
  readonly SHARE_ORIGIN?: string;
}

const ROUTE = /^\/v1\/(computer|guest|phone)\/([^/]+)$/u;
/** The one website whose pages may connect, and only as a guest. */
const SHARE_ORIGIN = "https://teyrin.app";

const GUEST_REFUSALS: Readonly<Record<string, number>> = {
  computer_offline: CLOSE_COMPUTER_OFFLINE,
  daily_limit: CLOSE_DAILY_LIMIT,
  too_many_connections: CLOSE_TOO_MANY,
};

function answer(status: number, error: string): Response {
  return Response.json(
    { error },
    { headers: { "Cache-Control": "no-store" }, status },
  );
}

async function takeReport(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return answer(405, "post_required");
  // Only the Teyrin apps send reports, and none of them is a web page.
  if (request.headers.has("Origin")) return answer(403, "no_web_pages");
  const { success } = await env.REPORTS.limit({
    key: request.headers.get("CF-Connecting-IP") ?? "unknown",
  });
  if (!success) return answer(429, "too_many_reports");
  if (Number(request.headers.get("Content-Length") ?? NaN) > MAX_REPORT_BYTES) {
    return answer(413, "too_large");
  }
  const text = await request.text();
  if (text.length > MAX_REPORT_BYTES) return answer(413, "too_large");
  const report = readReport(text);
  if (!report) return answer(400, "not_a_report");
  if (!env.REPORT_TO) return answer(503, "reports_not_set_up");
  try {
    await env.REPORT_EMAIL.send({
      ...reportEmail(report),
      from: "reports@teyrin.app",
      to: env.REPORT_TO,
    });
  } catch {
    // The app keeps what was written, so the person can try again.
    return answer(502, "not_sent");
  }
  return Response.json({ ok: true });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname === "/v1/reports") return takeReport(request, env);
    const [, role, linkId] = ROUTE.exec(url.pathname) ?? [];
    if (!role || !linkId || !isLinkId(linkId)) return answer(404, "not_found");
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return answer(426, "websocket_required");
    }
    // The Teyrin apps aren't web pages, and a guest is always on ours.
    const allowed =
      role === "guest" ? (env.SHARE_ORIGIN ?? SHARE_ORIGIN) : null;
    if (request.headers.get("Origin") !== allowed) {
      return answer(403, "no_web_pages");
    }
    const { success } = await env.CONNECTS.limit({
      key: request.headers.get("CF-Connecting-IP") ?? "unknown",
    });
    if (!success) return answer(429, "too_many_connections");
    return env.ROOMS.get(env.ROOMS.idFromName(linkId)).fetch(request);
  },
} satisfies ExportedHandler<Env>;

export class PhoneLinkRoom extends DurableObject<Env> {
  readonly #room: LinkRoom;

  public constructor(context: DurableObjectState, env: Env) {
    super(context, env);
    // Answered by the runtime, so keeping a computer connected wakes nothing.
    context.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
    this.#room = new LinkRoom({
      loadUsage: () => context.storage.kv.get<RoomUsage>("usage"),
      now: () => Date.now(),
      saveUsage: (usage) => context.storage.kv.put("usage", usage),
      sockets: () => context.getWebSockets().map(roomSocket),
    });
  }

  public override fetch(request: Request): Response {
    const url = new URL(request.url);
    const [, role, linkId] = ROUTE.exec(url.pathname) ?? [];
    if (!role || !linkId) return answer(404, "not_found");
    const pair = new WebSocketPair();
    if (role === "computer") {
      this.ctx.acceptWebSocket(pair[1]);
      this.#room.admitComputer(roomSocket(pair[1]), url.host, linkId);
    } else {
      const admission = this.#room.checkPhone();
      if (!admission.ok) {
        const code = GUEST_REFUSALS[admission.error];
        if (role !== "guest" || !code) {
          return answer(admission.status, admission.error);
        }
        pair[1].accept();
        pair[1].close(code, admission.error);
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      this.ctx.acceptWebSocket(pair[1]);
      this.#room.admitPhone(roomSocket(pair[1]), admission.stream);
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  public override async webSocketMessage(
    socket: WebSocket,
    data: string | ArrayBuffer,
  ): Promise<void> {
    await this.#room.message(
      roomSocket(socket),
      typeof data === "string" ? data : new Uint8Array(data),
    );
  }

  public override webSocketClose(socket: WebSocket): void {
    const wrapper = roomSocket(socket);
    this.#room.closed(wrapper);
    // Answer, or the other end waits for a reply that never comes.
    wrapper.close(CLOSE_NORMAL, "Finished");
  }

  public override webSocketError(socket: WebSocket): void {
    this.#room.closed(roomSocket(socket));
  }
}

const wrappers = new WeakMap<WebSocket, RoomSocket>();

/** The same socket always gets the same wrapper, so the room can compare them. */
function roomSocket(socket: WebSocket): RoomSocket {
  const existing = wrappers.get(socket);
  if (existing) return existing;
  const wrapper: RoomSocket = {
    close: (code, reason) => {
      try {
        socket.close(code, reason);
      } catch {
        // Already closed.
      }
    },
    getState: () =>
      (socket.deserializeAttachment() as RoomSocketState | null) ?? undefined,
    send: (data) => {
      try {
        socket.send(data);
      } catch {
        // Closing. Its close event tidies up.
      }
    },
    setState: (state) => socket.serializeAttachment(state),
  };
  wrappers.set(socket, wrapper);
  return wrapper;
}
