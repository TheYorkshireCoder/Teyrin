import { expect, test, type Page } from "@playwright/test";

type PlanState = "active" | "none";

async function openAbout(
  page: Page,
  available: boolean,
  state: PlanState,
  usedPercent = 40,
  options?: {
    readonly cloud?: Record<string, unknown>;
    readonly freeModelsEnabled?: boolean;
    readonly plans?: readonly {
      readonly computersPerSeat: number;
      readonly id: "business" | "pro" | "professional";
      readonly intervals: readonly ("annual" | "monthly")[];
      readonly maxSeats: number;
      readonly models: readonly string[];
      readonly name: string;
      readonly summary: string;
    }[];
    readonly freeModelsAvailable?: boolean;
    readonly passkeys?: "waits" | "works";
    readonly planId?: "business" | "pro" | "professional";
    readonly planName?: string;
    readonly topUpAvailable?: boolean;
    readonly usageExtra?: Record<string, unknown>;
  },
) {
  await page.addInitScript(
    ({ available, state, usedPercent, options }) => {
      const calls: unknown[] = [];
      (window as unknown as { __calls: unknown[] }).__calls = calls;
      const base = { available, schemaVersion: 1 };
      let freeEnabled = options?.freeModelsEnabled === true;
      const none = () => ({
        ...base,
        ...(freeEnabled ? { freeModelsEnabled: true } : {}),
        planId: "personal",
        planName: "Personal",
        state: "none",
      });
      const active = {
        ...base,
        paidThrough: Date.UTC(2027, 1, 28, 12),
        planId: options?.planId ?? "business",
        planName: options?.planName ?? "Business",
        seats: options?.planId === "professional" ? 1 : 4,
        state: "active",
      };
      let view: unknown = state === "active" ? active : none();
      let cloud: Record<string, unknown> | undefined = options?.cloud;
      let passkeys: unknown[] = [];
      let stopWaiting: (() => void) | undefined;
      Object.defineProperty(window, "teyrin", {
        configurable: true,
        value: {
          provider: {
            getState: async () => {
              calls.push("provider:getState");
              const models =
                (view as { state?: string }).state === "active"
                  ? [
                      "deepseek-v4.1-flash",
                      "glm-5.3",
                      "kimi-k3.1-pro",
                      "nemotron-3.5-lightning-free",
                    ]
                  : freeEnabled
                    ? ["nemotron-3.5-lightning-free"]
                    : [];
              return {
                configured: models.length > 0,
                profiles:
                  models.length > 0
                    ? [
                        {
                          configured: true,
                          endpoint:
                            "https://billing.example/v1/chat/completions",
                          guidance: { capabilities: ["chat"], description: "" },
                          id: "teyrin",
                          local: false,
                          model: models[0],
                          modelEntries: models.map((id) => ({
                            id,
                            label:
                              id === "deepseek-v4.1-flash"
                                ? "DeepSeek V4.1 Flash"
                                : id === "glm-5.3"
                                  ? "GLM-5.3"
                                  : id === "kimi-k3.1-pro"
                                    ? "Kimi K3.1 Pro"
                                    : "Nemotron 3.5 Lightning (Free)",
                          })),
                          models,
                          provider: "Teyrin plan",
                          requiresCredential: false,
                        },
                      ]
                    : [],
                researchProfiles: [],
              };
            },
            setDisabled: async (input: unknown) => calls.push(input),
          },
          about: { get: async () => ({ crashes: 0, version: "0.9.0" }) },
          ...(cloud
            ? {
                cloudSync: {
                  acceptPlanExtras: async (accepted: boolean) => {
                    calls.push({ accepted });
                    cloud = { ...cloud, planAgreed: true };
                    return cloud;
                  },
                  status: async () => cloud,
                },
              }
            : {}),
          subscription: {
            ...(options?.passkeys
              ? {
                  passkeyAdd: async () => {
                    calls.push("passkeyAdd");
                    return (passkeys = [
                      {
                        addedAt: Date.UTC(2027, 0, 5, 12),
                        id: "one",
                        madeOn: "mac",
                      },
                    ]);
                  },
                  passkeyCancel: async () => stopWaiting?.(),
                  passkeyList: async () => passkeys,
                  passkeyRemove: async (id: string) => {
                    calls.push({ passkeyRemove: id });
                    return (passkeys = []);
                  },
                  passkeySignIn: async () => {
                    calls.push("passkeySignIn");
                    if (options.passkeys === "waits")
                      await new Promise<void>((_done, fail) => {
                        stopWaiting = () =>
                          fail(new Error("The sign-in was cancelled."));
                      });
                    return (view = active);
                  },
                }
              : {}),
            activate: async (code: string) => {
              calls.push(code);
              if (code !== "GOOD") throw new Error("The code is wrong.");
              return (view = active);
            },
            addComputer: async (input?: { mine?: boolean }) => {
              calls.push({ addComputer: input });
              return input?.mine
                ? { copied: true, expiresAt: 0 }
                : { code: "ABCDE-FGHJK-MNPQR-STUVW", expiresAt: 0 };
            },
            billing: async () => calls.push("billing"),
            ...(options?.plans
              ? {
                  plans: async () => {
                    calls.push("subscription:plans");
                    return {
                      freeModels: ["nemotron-3.5-lightning-free"],
                      freeModelsAvailable: options.freeModelsAvailable === true,
                      plans: options.plans,
                      topUpAvailable: options.topUpAvailable === true,
                    };
                  },
                }
              : {}),
            refresh: async () => view,
            removeComputer: async () => (view = none()),
            setFreeModels: async (enabled: boolean) => {
              calls.push({ freeModels: enabled });
              freeEnabled = enabled;
              return (view = none());
            },
            status: async () => view,
            subscribe: async (input: unknown) => {
              calls.push(input);
              return (view = { ...none(), state: "waiting" });
            },
            topUp: async () => calls.push("topUp"),
            usage: async () => ({
              resetsAt: Date.UTC(2027, 1, 28, 12),
              usedPercent,
              ...(options?.usageExtra ?? {}),
            }),
          },
        },
      });
    },
    { available, options, state, usedPercent },
  );
  await page.goto("/");
  await page.getByRole("button", { exact: true, name: "Settings" }).click();
  await page.getByRole("tab", { name: "Plans & Usage" }).click();
}

test("a build without billing shows no plan at all", async ({ page }) => {
  await openAbout(page, false, "none");
  await page.getByRole("tab", { name: "About" }).click();
  await expect(page.getByRole("tabpanel")).toContainText("0.9.0");
  await expect(page.getByRole("region", { name: /^Plan/u })).toHaveCount(0);
});

test("Settings About links to Plans & Usage without duplicating the full plan card", async ({
  page,
}) => {
  await openAbout(page, true, "none", 40, {
    plans: [
      {
        computersPerSeat: 3,
        id: "professional",
        intervals: ["monthly"],
        maxSeats: 1,
        models: [],
        name: "Plus",
        summary: "Plus summary",
      },
    ],
  });
  await page.getByRole("tab", { name: "About" }).click();
  await expect(page.getByRole("region", { name: /^Plan/u })).toHaveCount(0);
  await page.getByRole("button", { name: "Open Plans & Usage" }).click();
  const card = page.getByRole("region", { name: "Plan: Personal" });
  await expect(card).toContainText("Up to 3 computers");
  await expect(card).not.toContainText("Most popular");
  await expect(card).toContainText(
    "When your monthly allowance is used, you can keep chatting on the included daily free model (fair-use daily limit)",
  );
  await expect(card).not.toContainText("wholesale");
  await expect(card).not.toContainText("fixed UTC");
});

test("choosing a plan opens payment, then waits for it", async ({ page }) => {
  await openAbout(page, true, "none");
  const card = page.getByRole("region", { name: "Plan: Personal" });
  await expect(card).toContainText("complete desktop application");
  await card.getByRole("button", { name: "Get Pro — £30/mo" }).click();
  await expect(card).toContainText("Finish the payment in your browser");
  await card.getByRole("button", { name: "Check payment" }).click();
  await expect(card.getByRole("status")).toContainText(
    "No payment has arrived",
  );
  expect(
    await page.evaluate(
      () => (window as unknown as { __calls: unknown[] }).__calls,
    ),
  ).toContainEqual({ plan: "pro", seats: 1 });
});

test("Business seat selector works when Business is configured in the catalogue", async ({
  page,
}) => {
  await openAbout(page, true, "none", 40, {
    plans: [
      {
        computersPerSeat: 3,
        id: "business",
        intervals: ["monthly"],
        maxSeats: 500,
        models: [],
        name: "Business",
        summary: "Team plan billed per seat.",
      },
    ],
  });
  const card = page.getByRole("region", { name: "Plan: Personal" });
  await card.getByRole("spinbutton", { name: "Seats" }).fill("5");
  await card.getByRole("button", { name: "View price" }).last().click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __calls: unknown[] }).__calls,
    ),
  ).toContainEqual({ plan: "business", seats: 5 });
});

test("an activation code is checked, refreshes providers immediately, and a wrong one says so", async ({
  page,
}) => {
  await openAbout(page, true, "none");
  const card = page.getByRole("region", { name: /^Plan/u });
  const field = card.getByRole("textbox", {
    name: "Code from your other device",
  });
  await field.fill("BAD");
  await card.getByRole("button", { name: "Use code" }).click();
  await expect(card.getByRole("status")).toContainText("The code is wrong");
  const beforeCalls = await page.evaluate(
    () => (window as unknown as { __calls: unknown[] }).__calls.length,
  );
  await field.fill("GOOD");
  await card.getByRole("button", { name: "Use code" }).click();
  await expect(card).toContainText("Paid until 28 February 2027. 4 seats.");
  const afterCalls = await page.evaluate(
    () => (window as unknown as { __calls: unknown[] }).__calls,
  );
  expect(afterCalls.slice(beforeCalls)).toContain("provider:getState");
});

test("hides unconfigured plans, supports Plus/Pro yearly toggle, and offers top-ups when enabled", async ({
  page,
}) => {
  await openAbout(page, true, "none", 40, {
    freeModelsAvailable: true,
    plans: [
      {
        computersPerSeat: 3,
        id: "professional",
        intervals: ["annual", "monthly"],
        maxSeats: 1,
        models: [],
        name: "Plus",
        summary: "Plus monthly or yearly.",
      },
      {
        computersPerSeat: 5,
        id: "pro",
        intervals: ["annual", "monthly"],
        maxSeats: 1,
        models: [],
        name: "Pro",
        summary: "Pro monthly or yearly.",
      },
    ],
  });
  const card = page.getByRole("region", { name: "Plan: Personal" });
  await expect(card).toContainText("Plus");
  await expect(card).toContainText("Pro");
  await expect(card).not.toContainText("Business");
  await card.getByRole("button", { name: "Yearly" }).click();
  await card.getByRole("button", { name: "Get Pro — £30/mo" }).click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __calls: unknown[] }).__calls,
    ),
  ).toContainEqual({ interval: "annual", plan: "pro", seats: 1 });
});

test("an active Plus plan shows Manage billing and Extra AI credit without a misleading Upgrade row", async ({
  page,
}) => {
  await openAbout(page, true, "active", 40, {
    planId: "professional",
    planName: "Plus",
    plans: [],
    topUpAvailable: true,
    usageExtra: { topUpBalanceUsd: 8 },
  });
  const card = page.getByRole("region", { name: "Plan: Plus" });
  await expect(card).toContainText("Manage billing");
  await expect(card).toContainText("Optional £10 top-up pack");
  await expect(card).not.toContainText("wholesale");
  await expect(card).not.toContainText("Upgrade to Pro");
  await card.getByRole("button", { name: "Manage billing" }).click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __calls: unknown[] }).__calls,
    ),
  ).toContain("billing");
});

test("enabling free starter models works without subscribing", async ({
  page,
}) => {
  await openAbout(page, true, "none", 0, {
    freeModelsAvailable: true,
    plans: [],
    usageExtra: { mode: "free" },
  });
  const card = page.getByRole("region", { name: "Plan: Personal" });
  await card.getByRole("button", { name: "Enable free" }).click();
  await expect(card).toContainText("Turn off");
  await expect(card).toContainText("free starter allowance");
});

test("a paid plan offers billing, extra credit, another computer and removal", async ({
  page,
}) => {
  await openAbout(page, true, "active", 40, {
    plans: [],
    topUpAvailable: true,
    usageExtra: {
      fiveHourUsedPercent: 12,
      topUpBalanceUsd: 10,
      weeklyUsedPercent: 25,
    },
  });
  const card = page.getByRole("region", { name: "Plan: Business" });
  await expect(card).toContainText("12% of 5-hour pace");
  await expect(card).toContainText("25% of week");
  await expect(card).toContainText("$10.00 extra credit");
  await card.getByRole("button", { name: "Buy extra credit" }).click();
  await card.getByRole("button", { name: "For a colleague" }).click();
  await expect(card.getByRole("status")).toContainText(
    "ABCDE-FGHJK-MNPQR-STUVW",
  );
  await expect(card.getByRole("button", { name: "View price" })).toHaveCount(0);
  await card.getByRole("button", { name: "Remove" }).click();
  await expect(
    page.getByRole("region", { name: "Plan: Personal" }),
  ).toBeVisible();
});

test("a plan shows how much of its AI is used and when it starts again", async ({
  page,
}) => {
  await openAbout(page, true, "active");
  const card = page.getByRole("region", { name: "Plan: Business" });
  await expect(card).toContainText("40% used. It starts again on 28 February.");
  await expect(
    card.getByRole("progressbar", { name: "Included AI used" }),
  ).toHaveAttribute("value", "40");
});

test("a used-up plan says when it returns and what still works", async ({
  page,
}) => {
  await openAbout(page, true, "active", 100);
  const card = page.getByRole("region", { name: "Plan: Business" });
  await expect(card).toContainText("Used up. It starts again after your");
  await expect(card).toContainText(
    "Included free model and your own keys still work.",
  );
});

test("B01 & B02: small positive balance never reads Used up, and extra credit consent can be authorised and revoked", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let consent: {
      capMicroUsd: number;
      consentId: string;
      expiresAt: number;
    } | null = null;
    const now = Date.UTC(2027, 1, 10, 14, 30);
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        about: { get: async () => ({ crashes: 0, version: "0.10.7" }) },
        provider: {
          getState: async () => ({
            configured: false,
            profiles: [],
            researchProfiles: [],
          }),
          setDisabled: async () => undefined,
        },
        subscription: {
          activate: async () => {
            throw new Error("unused");
          },
          addComputer: async () => ({ code: "ABCDE", expiresAt: 0 }),
          billing: async () => undefined,
          clearTopUpConsent: async () => {
            consent = null;
            return { cleared: true };
          },
          getTopUpConsent: async () => consent,
          plans: async () => ({
            freeModels: ["nemotron-3.5-lightning-free"],
            freeModelsAvailable: true,
            plans: [],
            topUpAvailable: true,
          }),
          refresh: async () => ({
            available: true,
            paidThrough: Date.UTC(2027, 1, 28, 12),
            planId: "professional",
            planName: "Plus",
            schemaVersion: 1,
            seats: 1,
            state: "active",
          }),
          removeComputer: async () => ({
            available: true,
            planId: "personal",
            planName: "Personal",
            schemaVersion: 1,
            state: "none",
          }),
          setTopUpConsent: async (input: { capUsd: number }) => {
            consent = {
              capMicroUsd: Math.round(input.capUsd * 1_000_000),
              consentId: "consent_ui_test_1234",
              expiresAt: now + 3_600_000,
            };
            return consent;
          },
          status: async () => ({
            available: true,
            paidThrough: Date.UTC(2027, 1, 28, 12),
            planId: "professional",
            planName: "Plus",
            schemaVersion: 1,
            seats: 1,
            state: "active",
          }),
          subscribe: async () => {
            throw new Error("unused");
          },
          topUp: async () => undefined,
          usage: async () => ({
            asOf: now,
            fiveHour: {
              heldMicroUsd: 0,
              limitMicroUsd: 1_625_000,
              remainingMicroUsd: 500_000,
              resetsAt: now + 2 * 3_600_000,
              settledMicroUsd: 1_125_000,
            },
            mode: "paid",
            monthly: {
              heldMicroUsd: 0,
              limitMicroUsd: 6_500_000,
              remainingMicroUsd: 5_000,
              resetsAt: Date.UTC(2027, 1, 28, 12),
              settledMicroUsd: 6_495_000,
            },
            resetsAt: Date.UTC(2027, 1, 28, 12),
            schemaVersion: 2,
            topUp: {
              availableMicroUsd: 8_000_000,
              balanceMicroUsd: 8_000_000,
              heldMicroUsd: 0,
            },
            usedPercent: 99,
            weekly: {
              heldMicroUsd: 0,
              limitMicroUsd: 3_900_000,
              remainingMicroUsd: 1_200_000,
              resetsAt: now + 2 * 86_400_000,
              settledMicroUsd: 2_700_000,
            },
          }),
        },
      },
    });
  });
  await page.goto("/");
  await page.getByRole("button", { exact: true, name: "Settings" }).click();
  await page.getByRole("tab", { name: "Plans & Usage" }).click();
  const card = page.getByRole("region", { name: "Plan: Plus" });
  await expect(card).toContainText("<1% left");
  await expect(card).not.toContainText("Used up.");
  await expect(card).not.toContainText("<$0.01 left");
  await expect(card).toContainText("Checked at");
  await expect(card).toContainText("Extra credit: $8.00 left");

  await card
    .getByRole("spinbutton", { name: /Extra credit spending cap/u })
    .fill("0.50");
  await card.getByRole("button", { name: "Authorise 1 hr" }).click();
  await expect(card).toContainText("Up to $0.50 authorised");
  await card.getByRole("button", { name: "Revoke limit" }).click();
  await expect(card).toContainText("Extra credit limit cleared.");
});

test("the plan's models are on the Models page, with a switch and no key", async ({
  page,
}) => {
  await openAbout(page, true, "active");
  await page.getByRole("tab", { name: /^Models/u }).click();
  const card = page.getByRole("region", { name: "Included with your plan" });
  await expect(card).toContainText("DeepSeek V4.1 Flash, GLM-5.3");
  await expect(card).toContainText("40% used");
  await expect(
    page.getByRole("combobox", { name: "Provider" }).getByText("Teyrin plan"),
  ).toHaveCount(0);
  await card.getByRole("switch", { name: "Use the included models" }).click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __calls: unknown[] }).__calls,
    ),
  ).toContainEqual({ disabled: true, providerId: "teyrin" });
});

test("chat model picker labels Teyrin plan and free models clearly", async ({
  page,
}) => {
  await openAbout(page, true, "active");
  await page.getByRole("button", { exact: true, name: "New chat" }).click();
  await page.locator("[data-model-picker]").click();
  const popup = page.getByRole("dialog", { name: "Choose a model" });
  await expect(popup).toContainText("In your plan");
  await popup.getByText("Teyrin plan", { exact: true }).click();
  await expect(popup).toContainText("Included free");
  await expect(popup).toContainText("Teyrin (zero retention)");
  await expect(popup).not.toContainText("Pay as you go");
});

const PLUS = { planId: "professional", planName: "Plus", plans: [] } as const;

const callsOn = (page: Page) =>
  page.evaluate(() => (window as unknown as { __calls: unknown[] }).__calls);

test("once subscribed there is nothing to set up, and another computer takes one code", async ({
  page,
}) => {
  await openAbout(page, true, "active", 40, {
    ...PLUS,
    cloud: { enabled: true, planAgreed: true, syncProviderKeys: true },
  });
  const card = page.getByRole("region", { name: "Plan: Plus" });
  await expect(card).toContainText("are kept in step and backed up every day");
  await expect(card).toContainText(
    "Your AI model keys work on all your devices",
  );
  await expect(card.getByTestId("plan-turn-on-cloud-sync")).toHaveCount(0);
  await expect(card).not.toContainText(/recovery key/iu);
  await expect(page.getByTestId("plan-extras-notice")).toHaveCount(0);
  await card.getByRole("button", { name: "Copy code" }).click();
  await expect(card.getByRole("status")).toContainText("Copied.");
  expect(await callsOn(page)).toContainEqual({ addComputer: { mine: true } });
});

test("someone who subscribed earlier is asked once before more is synced", async ({
  page,
}) => {
  await openAbout(page, true, "active", 40, {
    ...PLUS,
    cloud: { enabled: true, planAgreed: false },
  });
  // Nothing is claimed that they have not said yes to.
  await expect(
    page.getByRole("region", { name: "Plan: Plus" }),
  ).not.toContainText("Your AI model keys work on all your devices");
  const notice = page.getByTestId("plan-extras-notice");
  await expect(notice).toContainText("Teyrin Cloud keeps an encrypted copy");
  await notice.getByRole("button", { name: "Turn it all on" }).click();
  await expect(notice).toHaveCount(0);
  expect(await callsOn(page)).toContainEqual({ accepted: true });
});

test("a second computer is asked for the code that brings its chats", async ({
  page,
}) => {
  await openAbout(page, true, "active", 40, {
    ...PLUS,
    cloud: { chatsOnAnotherDevice: true, enabled: false, planAgreed: true },
  });
  const card = page.getByRole("region", { name: "Plan: Plus" });
  await expect(card).toContainText("Bring your chats here");
  await card
    .getByRole("textbox", { name: "Code from your other device" })
    .fill("GOOD");
  await card.getByRole("button", { name: "Use code" }).click();
  await expect.poll(() => callsOn(page)).toContain("GOOD");
});

test("what a plan starts is said beside the Subscribe buttons", async ({
  page,
}) => {
  await openAbout(page, true, "none", 40, {
    plans: [
      {
        computersPerSeat: 3,
        id: "professional",
        intervals: ["monthly"],
        maxSeats: 1,
        models: [],
        name: "Plus",
        summary: "Plus summary",
      },
    ],
  });
  const covers = page.getByTestId("plan-covers");
  await expect(covers).toContainText("Subscribing turns all of this on");
  await expect(covers).toContainText("those sign-ins to use for you");
});

test("a passkey signs this computer in to the plan", async ({ page }) => {
  await openAbout(page, true, "none", 40, { passkeys: "works" });
  const card = page.getByRole("region", { name: /^Plan/u });
  await card.getByRole("button", { exact: true, name: "Sign in" }).click();
  await expect(
    page.getByRole("region", { name: "Plan: Business" }),
  ).toBeVisible();
});

test("a sign-in left in the browser can be cancelled", async ({ page }) => {
  await openAbout(page, true, "none", 40, { passkeys: "waits" });
  const card = page.getByRole("region", { name: /^Plan/u });
  const signIn = card.getByRole("button", { exact: true, name: "Sign in" });
  await signIn.click();
  await expect(card).toContainText("Finish in your browser");
  await expect(signIn).toBeDisabled();
  await card.getByRole("button", { exact: true, name: "Cancel" }).click();
  await expect(card).toContainText("The sign-in was cancelled.");
  await expect(card).not.toContainText("Finish in your browser");
  await expect(signIn).toBeEnabled();
});

test("passkeys are added and removed beside the plan", async ({ page }) => {
  await openAbout(page, true, "active", 40, {
    cloud: { enabled: true, planAgreed: true },
    passkeys: "works",
  });
  const card = page.getByRole("region", { name: /^Plan/u });
  await card.getByRole("button", { name: "Add a passkey" }).click();
  await expect(card).toContainText("Passkey added.");
  await expect(card).toContainText("Added 5 Jan 2027 on a Mac");
  await expect(card.getByRole("button", { name: "Add another" })).toBeVisible();
  await card.getByRole("button", { name: /^Remove the passkey/u }).click();
  await expect(card).toContainText("Passkey removed.");
  await expect(card).not.toContainText("Added 5 Jan 2027");
});

test("no passkey is offered until there are synced chats to open", async ({
  page,
}) => {
  await openAbout(page, true, "active", 40, {
    cloud: { enabled: false, planAgreed: true },
    passkeys: "works",
  });
  const card = page.getByRole("region", { name: /^Plan/u });
  await expect(card.getByText("Add a computer").first()).toBeVisible();
  await expect(card.getByRole("button", { name: /passkey/iu })).toHaveCount(0);
});
