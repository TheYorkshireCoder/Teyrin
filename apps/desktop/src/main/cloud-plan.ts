import type { CloudSyncStatusViewV1 } from "./cloud-sync-runtime.js";

/**
 * Subscribing is the yes. Once there is a plan, sync, AI model keys,
 * connections and paired phones start by themselves, and anything the owner
 * turns off stays off.
 */
export interface CloudPlanRuntimeV1 {
  agreeToPlan(options?: {
    readonly everything?: boolean;
  }): Promise<CloudSyncStatusViewV1>;
  autoSetupOnFirstSubscription(): Promise<{
    readonly status: CloudSyncStatusViewV1;
  }>;
  connectExistingVault(recoveryKey: string): Promise<unknown>;
  hasRecoveryKey(recoveryKey: string): Promise<boolean>;
  syncIfEnabled(): Promise<unknown>;
}

export interface StartPlanOptionsV1 {
  /** The owner has just subscribed, or entered a code for a plan. */
  readonly agreed?: boolean;
  /** Subscribed before the plan said this, and has now said yes. */
  readonly everything?: boolean;
  /** From another of the owner's computers, so both have the same chats. */
  readonly recoveryKey?: string;
}

export async function startPlanV1(
  runtime: CloudPlanRuntimeV1,
  options: StartPlanOptionsV1 = {},
): Promise<void> {
  if (options.agreed || options.everything) {
    await runtime.agreeToPlan(options.everything ? { everything: true } : {});
  }
  const { recoveryKey } = options;
  if (recoveryKey && !(await runtime.hasRecoveryKey(recoveryKey))) {
    await runtime.connectExistingVault(recoveryKey);
    return;
  }
  const before = await runtime.autoSetupOnFirstSubscription();
  if (before.status.enabled) await runtime.syncIfEnabled();
}

const RECOVERY_KEY = /TEYRIN-SYNC-(?:[0-9A-F]{8}-){8}[0-9A-F]{4}/u;

/**
 * One code sets up another of the owner's computers: the plan's single-use
 * code, then the key that opens their synced chats. Teyrin's servers only ever
 * see the first half. Either half is accepted alone, as older versions gave.
 */
export function readPlanCodeV1(raw: unknown): {
  readonly activationCode?: string;
  readonly recoveryKey?: string;
} {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 400) {
    throw new Error("Enter the code from your other device.");
  }
  // A long code picks up line breaks when it is sent in a message.
  const text = raw.toUpperCase().replace(/\s+/gu, "");
  const recoveryKey = RECOVERY_KEY.exec(text)?.[0];
  if (!recoveryKey && text.includes("TEYRIN-SYNC-")) {
    throw new Error(
      "Part of that code is missing. Copy it again and paste all of it.",
    );
  }
  const activationCode = (
    recoveryKey ? text.replace(recoveryKey, "") : text
  ).replace(/^[-.]+|[-.]+$/gu, "");
  return {
    ...(activationCode ? { activationCode } : {}),
    ...(recoveryKey ? { recoveryKey } : {}),
  };
}

export function writePlanCodeV1(
  activationCode: string,
  recoveryKey?: string,
): string {
  return recoveryKey ? `${activationCode}-${recoveryKey}` : activationCode;
}
