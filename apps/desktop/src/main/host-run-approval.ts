/**
 * "Always allow" for host commands is kept per folder: allowing one project's
 * commands never allows another's.
 */
export const HOST_RUN_UNSCOPED_KEY = "code.host_run:unscoped";

export function hostRunApprovalKey(request: {
  readonly kind: string;
  readonly payload: unknown;
}): string | undefined {
  if (request.kind !== "code.host_run") return undefined;
  const payload = request.payload as Record<string, unknown> | null;
  const workspace = payload?.["workspace"];
  // A request without a usable folder never becomes a standing permission: the
  // owner is approving one run in one folder, not an unidentified one.
  return typeof workspace === "string" && /^ws_[a-z0-9]{6,32}$/u.test(workspace)
    ? `code.host_run:${workspace}`
    : HOST_RUN_UNSCOPED_KEY;
}
