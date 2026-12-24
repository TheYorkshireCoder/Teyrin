import type { IpcMainInvokeEvent } from "electron";

export interface TrustedIpcSenderPolicy {
  readonly developmentUrl?: string;
  readonly expectedPackagedUrl: string;
  readonly expectedWebContentsId: number | undefined;
  readonly packaged: boolean;
}

/** Validates the exact registered Electron main frame and approved application URL. */
export function isTrustedIpcSender(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  policy: TrustedIpcSenderPolicy,
): boolean {
  if (
    !policy.expectedWebContentsId ||
    event.sender.id !== policy.expectedWebContentsId ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    return false;
  }
  const expected = expectedRendererUrl(policy);
  return expected !== undefined && event.senderFrame.url === expected;
}

export function approvedDevelopmentUrl(
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "http:" ||
      (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") ||
      url.username ||
      url.password ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "") ||
      url.search
    ) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}

function expectedRendererUrl(
  policy: TrustedIpcSenderPolicy,
): string | undefined {
  if (policy.packaged) return new URL(policy.expectedPackagedUrl).href;
  return (
    approvedDevelopmentUrl(policy.developmentUrl) ??
    new URL(policy.expectedPackagedUrl).href
  );
}
