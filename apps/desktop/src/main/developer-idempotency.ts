import { createHash, randomUUID } from "node:crypto";

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Creates a bounded key for a local developer-connector mutation. Resource
 * identity belongs in the canonical request payload, not in an unbounded key.
 */
export function createDeveloperMutationIdempotencyKey(action: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(action)) {
    throw new TypeError("Developer mutation action must be a safe identifier.");
  }
  const key = `${action}_${randomUUID()}`;
  if (!SAFE_IDENTIFIER.test(key)) {
    throw new TypeError("Developer mutation idempotency key is invalid.");
  }
  return key;
}

/**
 * Produces a repeatable local-state key for a recovery mutation without
 * embedding a legacy connection identifier in the bounded key itself.
 *
 * The opaque identity is represented by a collision-resistant digest. It is
 * never accepted from the renderer and is not a replacement for the canonical
 * request/payload fingerprint stored by the repository.
 */
export function createDeveloperRecoveryIdempotencyKey(
  action: string,
  canonicalIdentity: string,
): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(action)) {
    throw new TypeError("Developer mutation action must be a safe identifier.");
  }
  if (typeof canonicalIdentity !== "string" || canonicalIdentity.length < 1) {
    throw new TypeError("Developer recovery identity must be non-empty.");
  }
  const digest = createHash("sha256")
    .update(canonicalIdentity, "utf8")
    .digest("hex")
    .slice(0, 32);
  const key = `${action}_${digest}`;
  if (!SAFE_IDENTIFIER.test(key)) {
    throw new TypeError("Developer recovery idempotency key is invalid.");
  }
  return key;
}
