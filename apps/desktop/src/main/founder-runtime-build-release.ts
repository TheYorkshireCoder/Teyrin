import { join } from "node:path";

import { rtSecretEncryption } from "./founder-runtime-integrations.js";
import { rtCodeWorkspaces } from "./founder-runtime-workspaces.js";
import type { FounderRuntimeContext } from "./founder-runtime-types.js";
import { BuildReleaseService } from "./build-release-runtime.js";
import { ReleaseCredentials } from "./release-credentials.js";

/*
 * The per-runtime build/release service. It reuses the runtime's own code
 * workspaces (so builds run in a folder the owner already opened) and the
 * runtime's secret encryption (so store keys stay in the existing secure
 * store). No new global singleton and no new credential store.
 */

const services = new WeakMap<FounderRuntimeContext, BuildReleaseService>();
const credentialStores = new WeakMap<
  FounderRuntimeContext,
  ReleaseCredentials
>();

export function rtReleaseCredentials(
  ctx: FounderRuntimeContext,
): ReleaseCredentials {
  const existing = credentialStores.get(ctx);
  if (existing) return existing;
  const created = new ReleaseCredentials({
    directory: join(ctx.state.secureDirectory, "release-credentials"),
    encryption: rtSecretEncryption(ctx),
    now: () => new Date(ctx.state.now()),
  });
  credentialStores.set(ctx, created);
  return created;
}

export function rtBuildRelease(
  ctx: FounderRuntimeContext,
): BuildReleaseService {
  const existing = services.get(ctx);
  if (existing) return existing;
  const created = new BuildReleaseService({
    credentials: rtReleaseCredentials(ctx),
    now: () => ctx.state.now(),
    rootDirectory: ctx.state.userDataDirectory,
    secureDirectory: ctx.state.secureDirectory,
    workspaces: rtCodeWorkspaces(ctx),
  });
  services.set(ctx, created);
  return created;
}

export function rtDisposeBuildRelease(ctx: FounderRuntimeContext): void {
  const existing = services.get(ctx);
  if (existing) {
    existing.dispose();
    services.delete(ctx);
  }
}
