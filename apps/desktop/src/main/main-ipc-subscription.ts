import { app, safeStorage, shell } from "electron";
import { join } from "node:path";

import { publishComputerCloudStatus } from "./main-ipc-cloud-sync.js";
import type { MainIpcContext } from "./main-context.js";
import { readBillingChannel, SubscriptionRuntime } from "./subscription.js";

const DAY_MS = 24 * 60 * 60_000;

let opened: Promise<SubscriptionRuntime> | undefined;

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
  if (readBillingChannel(app.getAppPath())) {
    // Contacts the billing service only if this computer has a plan.
    const renew = () =>
      void loading
        .then(async (runtime) => {
          const before = await runtime.status().catch(() => undefined);
          const after = await runtime.refresh();
          if (before?.state === "waiting" && isPaidState(after.state)) {
            notifyCloudChanged();
          } else if (isPaidState(before?.state) !== isPaidState(after.state)) {
            notifyCloudChanged();
          }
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
      if (!isPaidState(before?.state) && isPaidState(next.state)) {
        notifyCloudChanged();
      } else if (isPaidState(before?.state) !== isPaidState(next.state)) {
        notifyCloudChanged();
      }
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
      return (await loading).subscribe({
        interval: input.interval,
        plan: input.plan,
        seats: input.seats,
        ...(input.startFresh === true ? { startFresh: true } : {}),
      });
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
  secureHandle(
    "teyrin:subscription:activate",
    "workspace.configure",
    async (code) => {
      const next = await wakeModels(
        await (await loading).activateWithCode(code),
      );
      notifyCloudChanged();
      return next;
    },
  );
  secureHandle(
    "teyrin:subscription:add-computer",
    "workspace.configure",
    async () => (await loading).addComputer(),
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
