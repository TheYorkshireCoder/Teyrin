import {
  startLoopbackOAuthReceiver,
  type LoopbackOAuthReceiver,
} from "./oauth-callback.js";

export type MicrosoftOAuthFlowKind = "connect" | "enable_sharepoint";

/**
 * Microsoft-specific installation of the shared loopback receiver.
 *
 * A callback that cannot prove the expected state is deliberately
 * non-terminal. It receives no exchange authority and cannot cancel the
 * legitimate browser flow. Valid provider denial and valid callbacks retain
 * the shared receiver's one-time terminal behavior.
 */
export function startMicrosoftOAuthCallbackReceiver(options: {
  readonly flow: MicrosoftOAuthFlowKind;
  readonly host: "127.0.0.1" | "localhost";
  readonly isExpectedTerminalState: (state: string) => boolean;
  readonly onCallback: (input: {
    readonly code: string;
    readonly state: string;
  }) => Promise<void>;
  readonly onTerminal?: () => void;
  readonly path: `/${string}`;
  readonly port: number;
}): Promise<LoopbackOAuthReceiver> {
  void options.flow;
  return startLoopbackOAuthReceiver({
    host: options.host,
    isExpectedTerminalState: options.isExpectedTerminalState,
    onCallback: options.onCallback,
    ...(options.onTerminal ? { onTerminal: options.onTerminal } : {}),
    path: options.path,
    port: options.port,
  });
}
