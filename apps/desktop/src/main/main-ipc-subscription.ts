import { app, clipboard, safeStorage, shell } from "electron";
import { join } from "node:path";

import { readPlanCodeV1, writePlanCodeV1 } from "./cloud-plan.js";
import {
  getCloudSyncRuntime,
  publishComputerCloudStatus,
  startCloudPlan,
} from "./main-ipc-cloud-sync.js";
import type { MainIpcContext } from "./main-context.js";
import { PasskeySignInV1 } from "./passkey-sign-in.js";
import { readBillingChannel, SubscriptionRuntime } from "./subscription.js";

const DAY_MS = 24 * 60 * 60_000;
const FORGET_COPIED_CODE_MS = 10 * 60_000;

let opened: Promise<SubscriptionRuntime> | undefined;
let passkeys: PasskeySignInV1 | undefined;

/** The one plan on this computer, shared by the plan card and chats. */
export function openSubscription(): Promise<SubscriptionRuntime> {
  opened ??= SubscriptionRuntime.create({
    channel: readBillingChannel(app.getAppPath()),
    encryption: safeStorage,
    file: join(app.getPath("userData"), "secure", "subscription.enc"),
    openExternal: (url) => shell.openExternal(url),
  });
  return opened;
}

/** The one place this computer signs in from, so a new try ends the last. */
export function openPasskeys(): PasskeySignInV1 {
  passkeys ??= new PasskeySignInV1({
    ask: async (action, body, withLicence) =>
      (await openSubscription()).askPasskeys(action, body, withLicence),
    openExternal: (url) => shell.openExternal(url),
  });
  return passkeys;
}

export function registerSubscriptionIpc(ctx: MainIpcContext): void {
  const {
    getCompanionServer,
    getFounderRuntime,
    getPrimaryWindow,
    requireNativeConfirmation,
    secureHandle,
  } = ctx;
  const loading = openSubscription();
  // Used-up models are rested for hours; a payment or plan change ends that.
  const wakeModels = async <T>(view: T): Promise<T> => {
    await getFounderRuntime()
      ?.refreshProviderModels("teyrin")
      .catch(() => undefined);
    return view;
  };
  const isPaidState = (state: string | undefined): boolean =>
    state === "active" || state === "grace";
  const notifyCloudChanged = () => {
    void publishComputerCloudStatus(getCompanionServer, getPrimaryWindow);
  };
  /** The plan screen shows the result, so nobody waits for a first sync. */
  const startInBackground = () => void startCloudPlan().catch(() => undefined);
  if (readBillingChannel(app.getAppPath())) {
    // Contacts the billing service only if this computer has a plan.
    const renew = () =>
      void loading
        .then(async (runtime) => {
          const before = await runtime.status().catch(() => undefined);
          const after = await runtime.refresh();
          if (isPaidState(after.state)) startInBackground();
          else if (isPaidState(before?.state)) notifyCloudChanged();
        })
        .catch(() => undefined);
    setTimeout(renew, 60_000).unref();
    setInterval(renew, DAY_MS).unref();
  }

  secureHandle("teyrin:subscription:status", "workspace.read", async () =>
    (await loading).status(),
  );
  secureHandle("teyrin:subscription:plans", "workspace.read", async () =>
    (await loading).plans(),
  );
  secureHandle(
    "teyrin:subscription:refresh",
    "workspace.configure",
    async () => {
      const runtime = await loading;
      const before = await runtime.status().catch(() => undefined);
      const next = await wakeModels(await runtime.refresh(true));
      if (isPaidState(next.state)) startInBackground();
      else if (isPaidState(before?.state)) notifyCloudChanged();
      return next;
    },
  );
  secureHandle("teyrin:subscription:usage", "workspace.read", async () =>
    (await loading).usage(),
  );
  secureHandle(
    "teyrin:subscription:set-free-models",
    "workspace.configure",
    async (enabled) =>
      wakeModels(await (await loading).setFreeModelsEnabled(enabled === true)),
  );
  secureHandle(
    "teyrin:subscription:subscribe",
    "workspace.configure",
    async (raw) => {
      const input = (raw ?? {}) as {
        interval?: unknown;
        plan?: unknown;
        seats?: unknown;
        startFresh?: unknown;
      };
      const next = await (
        await loading
      ).subscribe({
        interval: input.interval,
        plan: input.plan,
        seats: input.seats,
        ...(input.startFresh === true ? { startFresh: true } : {}),
      });
      // The plan's features are described beside the button. Nothing starts
      // until the payment arrives.
      await (await getCloudSyncRuntime())?.agreeToPlan();
      return next;
    },
  );
  secureHandle("teyrin:subscription:top-up", "workspace.configure", async () =>
    (await loading).topUp(),
  );
  secureHandle(
    "teyrin:subscription:set-top-up-consent",
    "workspace.configure",
    async (raw) => {
      const input = (raw ?? {}) as { capUsd?: unknown; ttlMs?: unknown };
      const capUsd = Number(input.capUsd);
      const ttlMs = typeof input.ttlMs === "number" ? input.ttlMs : 60 * 60_000;
      return (await loading).setTopUpConsent(capUsd, ttlMs);
    },
  );
  secureHandle(
    "teyrin:subscription:clear-top-up-consent",
    "workspace.configure",
    async () => {
      (await loading).clearTopUpConsent();
      return { cleared: true };
    },
  );
  secureHandle(
    "teyrin:subscription:get-top-up-consent",
    "workspace.read",
    async () => (await loading).getTopUpConsent() ?? null,
  );
  /** Puts this computer on the plan, with the chats when there is a key. */
  const joinPlan = async ({
    activationCode,
    recoveryKey,
  }: {
    readonly activationCode?: string;
    readonly recoveryKey?: string;
  }) => {
    const runtime = await loading;
    const hasPlan = isPaidState((await runtime.status()).state);
    if (!activationCode && !hasPlan) {
      throw new Error(
        "That code opens your synced chats but has no plan in it. Choose Add a computer on your other computer and paste the code it copies.",
      );
    }
    const next =
      activationCode && !hasPlan
        ? await wakeModels(await runtime.activateWithCode(activationCode))
        : await runtime.status();
    if (recoveryKey) {
      try {
        await startCloudPlan({ agreed: true, recoveryKey });
      } catch (error) {
        throw new Error(
          `Your plan is on, but your chats could not be linked yet. ${
            error instanceof Error ? error.message : "Try again."
          }`,
          { cause: error },
        );
      }
    } else {
      await (await getCloudSyncRuntime())?.agreeToPlan();
      startInBackground();
    }
    return next;
  };
  secureHandle(
    "teyrin:subscription:activate",
    "workspace.configure",
    async (raw) => joinPlan(readPlanCodeV1(raw)),
  );
  const chatsKey = async () =>
    (await (await getCloudSyncRuntime())?.exportPhoneHandoffData())
      ?.recoveryKey;
  secureHandle(
    "teyrin:subscription:passkey-sign-in",
    "workspace.configure",
    async () => {
      const signedIn = await openPasskeys().signIn();
      const next = await joinPlan(signedIn);
      if (!signedIn.recoveryKey) {
        throw new Error(
          "Your plan is on, but this passkey can't open your chats here. On the device that has them, choose Add a computer and paste the code it copies.",
        );
      }
      return next;
    },
  );
  secureHandle(
    "teyrin:subscription:passkey-add",
    "workspace.configure",
    async () => {
      const recoveryKey = await chatsKey();
      if (!recoveryKey) {
        throw new Error("Turn on Cloud Sync in Backup & Data first.");
      }
      await openPasskeys().add(recoveryKey);
      return openPasskeys().list(recoveryKey);
    },
  );
  secureHandle(
    "teyrin:subscription:passkey-list",
    "workspace.read",
    async () => {
      const recoveryKey = await chatsKey();
      return recoveryKey ? openPasskeys().list(recoveryKey) : [];
    },
  );
  secureHandle(
    "teyrin:subscription:passkey-remove",
    "workspace.configure",
    async (id) => {
      const recoveryKey = await chatsKey();
      if (typeof id !== "string" || !recoveryKey) {
        throw new Error("Choose a passkey to remove.");
      }
      await requireNativeConfirmation(
        "Remove this passkey?",
        "It will no longer sign you in to Teyrin. Devices that are already signed in stay signed in. You can also delete it from your passwords app.",
      );
      await openPasskeys().remove(recoveryKey, id);
      return openPasskeys().list(recoveryKey);
    },
  );
  secureHandle(
    "teyrin:subscription:passkey-cancel",
    "workspace.configure",
    async () => openPasskeys().cancel(),
  );
  secureHandle(
    "teyrin:subscription:add-computer",
    "workspace.configure",
    async (raw) => {
      const runtime = await loading;
      const { planId } = await runtime.status();
      // A colleague's code must not open the owner's own chats.
      const forTeammate =
        planId === "business" &&
        (raw as { mine?: unknown } | undefined)?.mine !== true;
      const recoveryKey = forTeammate ? undefined : await chatsKey();
      if (recoveryKey) {
        await requireNativeConfirmation(
          "Copy a code for your other computer?",
          "Paste it into Teyrin there, in Settings, Plan. It adds your plan and opens your synced chats, so only use it on a computer that is yours. The plan part works once, for 24 hours.",
        );
      }
      const { code, expiresAt } = await runtime.addComputer();
      if (!recoveryKey) return { code, expiresAt };
      // Copied from here, so the window never holds the key.
      const text = writePlanCodeV1(code, recoveryKey);
      clipboard.writeText(text);
      setTimeout(() => {
        if (clipboard.readText() === text) clipboard.clear();
      }, FORGET_COPIED_CODE_MS).unref();
      return { copied: true, expiresAt };
    },
  );
  secureHandle("teyrin:subscription:billing", "workspace.configure", async () =>
    (await loading).openBilling(),
  );
  secureHandle(
    "teyrin:subscription:remove-computer",
    "workspace.configure",
    async () => {
      await requireNativeConfirmation(
        "Remove this computer from the plan",
        "Teyrin keeps working here on the Personal plan and nothing is deleted. This does not cancel the subscription; use Manage billing for that.",
      );
      const next = await wakeModels(await (await loading).removeComputer());
      notifyCloudChanged();
      return next;
    },
  );
}
