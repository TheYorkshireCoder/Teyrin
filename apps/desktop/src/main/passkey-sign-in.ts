import type * as CloudSyncModule from "@teyrin/cloud-sync" with {
  "resolution-mode": "import",
};

import { startLoopbackOAuthReceiver } from "./oauth-callback.js";

const SIGN_IN_PAGE = "https://teyrin.app/sign-in/";
/** As long as the server keeps a sign-in open. */
const WAIT_MS = 10 * 60_000;

export type PasskeyActionV1 = "collect" | "list" | "remove" | "save" | "start";

export interface PasskeySignInOptionsV1 {
  /** `withLicence` proves this computer is on the plan. */
  readonly ask: (
    action: PasskeyActionV1,
    body: Record<string, unknown>,
    withLicence: boolean,
  ) => Promise<Record<string, unknown>>;
  readonly openExternal: (url: string) => Promise<void>;
  readonly page?: string;
  readonly platform?: NodeJS.Platform;
  readonly waitMs?: number;
}

export interface PasskeyViewV1 {
  readonly addedAt: number;
  readonly id: string;
  readonly lastUsedAt?: number;
  readonly madeOn: "android" | "ios" | "linux" | "mac" | "windows";
}

export interface PasskeySignedInV1 {
  readonly activationCode: string;
  /** Missing when this passkey can't unlock chats on this computer. */
  readonly recoveryKey?: string;
}

interface PageAnswer {
  readonly answer: Record<string, unknown>;
  readonly credentialId: string;
  /** The passkey's own secret, which never reaches Teyrin's server. */
  readonly secret?: Buffer;
}

/**
 * Signs this computer in to a plan with a passkey, or adds one. The browser
 * does the passkey part, because that is where a phone's or password app's
 * passkeys can be used, then comes back to a port only this computer can reach.
 */
export class PasskeySignInV1 {
  readonly #options: PasskeySignInOptionsV1;
  #stop: (() => void) | undefined;

  constructor(options: PasskeySignInOptionsV1) {
    this.#options = options;
  }

  /** Ends a wait for the browser, such as when its page was closed. */
  cancel(): void {
    this.#stop?.();
  }

  async add(recoveryKey: string): Promise<void> {
    const sync = await import("@teyrin/cloud-sync");
    const ownerProof = sync.passkeyOwnerProof(recoveryKey);
    const { credentialId, secret } = await this.#visitPage(
      sync,
      { ownerProof },
      true,
    );
    if (!secret) throw new Error("This passkey can't unlock your chats.");
    await this.#options.ask(
      "save",
      {
        credentialId,
        madeOn: madeOn(this.#options.platform ?? process.platform),
        ownerProof,
        sealedKey: sync.lockRecoveryKey(recoveryKey, secret, credentialId),
      },
      true,
    );
  }

  async signIn(): Promise<PasskeySignedInV1> {
    const sync = await import("@teyrin/cloud-sync");
    const { answer, credentialId, secret } = await this.#visitPage(
      sync,
      {},
      false,
    );
    const { activationCode, sealedKey } = answer;
    if (typeof activationCode !== "string") throw notUsable();
    if (!secret || typeof sealedKey !== "string") return { activationCode };
    try {
      return {
        activationCode,
        recoveryKey: sync.unlockRecoveryKey(sealedKey, secret, credentialId),
      };
    } catch {
      // The same passkey can give another secret in some password apps.
      return { activationCode };
    }
  }

  async list(recoveryKey: string): Promise<readonly PasskeyViewV1[]> {
    const sync = await import("@teyrin/cloud-sync");
    const { passkeys } = await this.#options.ask(
      "list",
      { ownerProof: sync.passkeyOwnerProof(recoveryKey) },
      true,
    );
    if (!Array.isArray(passkeys)) throw notUsable();
    return passkeys.flatMap((entry: Record<string, unknown>) => {
      const { addedAt, credentialId, lastUsedAt } = entry;
      return typeof credentialId === "string" && typeof addedAt === "number"
        ? [
            {
              addedAt,
              id: credentialId,
              ...(typeof lastUsedAt === "number" ? { lastUsedAt } : {}),
              madeOn: entry["madeOn"] as PasskeyViewV1["madeOn"],
            },
          ]
        : [];
    });
  }

  /** One passkey, or every one when the chats they open are deleted. */
  async remove(recoveryKey: string, id?: string): Promise<void> {
    const sync = await import("@teyrin/cloud-sync");
    await this.#options.ask(
      "remove",
      {
        ...(id === undefined ? {} : { credentialId: id }),
        ownerProof: sync.passkeyOwnerProof(recoveryKey),
      },
      true,
    );
  }

  async #visitPage(
    sync: typeof CloudSyncModule,
    start: Record<string, unknown>,
    withLicence: boolean,
  ): Promise<PageAnswer> {
    this.cancel();
    const mine = sync.newPasskeyRequest();
    const { id } = await this.#options.ask(
      "start",
      { ...start, verifierHash: mine.verifierHash },
      withLicence,
    );
    if (typeof id !== "string" || !/^[\w-]{43}$/u.test(id)) throw notUsable();

    let settle!: (answer: PageAnswer) => void;
    let fail!: (error: Error) => void;
    const returned = new Promise<PageAnswer>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    // It may fail before the browser has opened and anybody is waiting.
    returned.catch(() => undefined);
    const receiver = await startLoopbackOAuthReceiver({
      formatError: (error) => (error instanceof Error ? error.message : ""),
      host: "127.0.0.1",
      isExpectedTerminalState: (state) => state === id,
      onCallback: async ({ code }) => {
        try {
          const answer = await this.#options.ask(
            "collect",
            { code, id, verifier: mine.verifier },
            false,
          );
          const { credentialId, sealedSecret } = answer;
          if (typeof credentialId !== "string") throw notUsable();
          settle({
            answer,
            credentialId,
            ...(typeof sealedSecret === "string"
              ? {
                  secret: sync.openPasskeySecret(
                    sealedSecret,
                    id,
                    mine.privateKey,
                  ),
                }
              : {}),
          });
        } catch (error) {
          const problem = error instanceof Error ? error : notUsable();
          fail(problem);
          throw problem;
        }
      },
      path: "/passkey",
      port: 0,
    });
    const stop = () => fail(new Error("The sign-in was cancelled."));
    this.#stop = stop;
    const timer = setTimeout(
      () => fail(new Error("The sign-in took too long. Try again.")),
      this.#options.waitMs ?? WAIT_MS,
    );
    timer.unref();
    try {
      const request = new URLSearchParams({
        id,
        key: mine.publicKey,
        to: new URL(receiver.redirectUri).port,
      });
      // After the #, so it is never sent to the website.
      await this.#options.openExternal(
        `${this.#options.page ?? SIGN_IN_PAGE}#${request}`,
      );
      return await returned;
    } finally {
      clearTimeout(timer);
      if (this.#stop === stop) this.#stop = undefined;
      receiver.close();
    }
  }
}

function notUsable(): Error {
  return new Error("The sign-in gave an answer Teyrin can't use. Try again.");
}

function madeOn(platform: NodeJS.Platform): PasskeyViewV1["madeOn"] {
  if (platform === "darwin") return "mac";
  return platform === "win32" ? "windows" : "linux";
}
