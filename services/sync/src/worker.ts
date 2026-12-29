import { createPublicKey } from "node:crypto";

import { D1SyncStorageV1, type SyncD1Database } from "./d1-store.js";
import { createSyncHandler } from "./index.js";

export interface SyncWorkerEnvironment {
  readonly DB: SyncD1Database;
  /** Ed25519 SPKI public key PEM matching `teyrin-billing` licence issuer. */
  readonly LICENCE_PUBLIC_KEY: string;
}

function buildHandler(env: SyncWorkerEnvironment) {
  if (!env.LICENCE_PUBLIC_KEY?.includes("BEGIN PUBLIC KEY")) {
    throw new Error("LICENCE_PUBLIC_KEY is not configured.");
  }
  return createSyncHandler({
    licencePublicKey: createPublicKey(env.LICENCE_PUBLIC_KEY),
    storage: new D1SyncStorageV1(env.DB),
  });
}

export default {
  fetch(request: Request, env: SyncWorkerEnvironment): Promise<Response> {
    return buildHandler(env).fetch(request);
  },
  scheduled(
    _event: unknown,
    env: SyncWorkerEnvironment,
    context: { waitUntil(work: Promise<unknown>): void },
  ): void {
    context.waitUntil(buildHandler(env).runScheduled());
  },
};
