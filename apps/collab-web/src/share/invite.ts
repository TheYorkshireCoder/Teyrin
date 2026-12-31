import { isLinkId } from "@teyrin/companion-protocol/link";

/** What an invite says. It is all after the #, so no server ever sees it. */
export interface ShareInvite {
  readonly fingerprint: string;
  readonly linkId: string;
  readonly room: string;
  readonly token: string;
}

export function parseShareInvite(hash: string): ShareInvite | undefined {
  const parts = new URLSearchParams(hash.replace(/^#/u, ""));
  const fingerprint = parts.get("key") ?? "";
  const linkId = parts.get("link") ?? "";
  const room = parts.get("room") ?? "";
  const token = parts.get("token") ?? "";
  return isLinkId(linkId) &&
    /^[\w-]{43}$/u.test(fingerprint) &&
    /^[\w.:-]{1,128}$/u.test(room) &&
    /^[\w.~-]{8,512}$/u.test(token)
    ? { fingerprint, linkId, room, token }
    : undefined;
}

/** Only this computer may stand in for the real link, for trying it out. */
export function linkAddress(page: {
  readonly hostname: string;
  readonly search: string;
}): string {
  const via = new URLSearchParams(page.search).get("via");
  const isLocal = ["127.0.0.1", "localhost"].includes(page.hostname);
  return isLocal && via && /^\d{2,5}$/u.test(via)
    ? `ws://localhost:${via}`
    : "wss://link.teyrin.app";
}
