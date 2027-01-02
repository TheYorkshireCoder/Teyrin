import { expect, test } from "@playwright/test";

test("Zero-clutter Playbook Suggestions in Skills Studio and folded Standing Orders & Follow-ups in Automations", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const standingOrders: {
      category: string;
      createdAt: string;
      enabled: boolean;
      id: string;
      instruction: string;
      quietWhenNothingNew: true;
      title: string;
      updatedAt: string;
    }[] = [
      {
        category: "revenue",
        createdAt: "2027-01-02T08:00:00.000Z",
        enabled: true,
        id: "so-1",
        instruction: "Alert me only when a payment fails or a trial converts.",
        quietWhenNothingNew: true,
        title: "Revenue pulse",
        updatedAt: "2027-01-02T08:00:00.000Z",
      },
    ];

    let followUps = [
      {
        capturedPhrases: ["Need fixed pricing rather than per-seat"],
        channel: "email",
        contactName: "Sam Taylor",
        createdAt: "2027-01-01T09:00:00.000Z",
        followUpCount: 1,
        id: "fu-1",
        lastTouchAt: "2027-01-01T09:00:00.000Z",
        maxFollowUps: 3,
        nextDueAt: "2027-01-02T09:00:00.000Z",
        organisation: "Northgate Electrical",
        status: "open",
        topic: "Q1 maintenance quote",
        updatedAt: "2027-01-01T09:00:00.000Z",
      },
    ];

    let pendingProposals = [
      {
        createdAt: "2027-01-02T08:30:00.000Z",
        diffPreview:
          "--- a/weekly-marketing-prep/SKILL.md\n+++ b/weekly-marketing-prep/SKILL.md\n+ Keep LinkedIn updates in plain British English without emoji overload.",
        id: "prop-1",
        kind: "patch",
        proposedContent:
          "Keep LinkedIn updates in plain British English without emoji overload.",
        reason: "Captured owner tone preference during chat.",
        status: "pending",
        targetSkillName: "weekly-marketing-prep",
        targetSkillTitle: "Weekly Marketing Prep",
      },
    ];

    const skillsList = [
      {
        body: "Draft weekly marketing updates.",
        canModifyPermissions: false,
        category: "Writing",
        description: "Prepare weekly updates and campaigns.",
        inputs: [],
        mode: "ask",
        name: "weekly-marketing-prep",
        readOnly: false,
        slashCommand: "/weekly-marketing-prep",
        source: "built_in",
        title: "Weekly Marketing Prep",
        trust: "built_in",
      },
    ];

    const buildProactiveState = () => ({
      activeItems: [],
      config: {
        enabled: true,
        intervalMinutes: 30,
        monitors: {
          calendar: true,
          commitments: true,
          email: true,
          followUps: true,
          github: false,
          standingOrders: [...standingOrders],
          watchedUrls: [],
        },
        paused: false,
        quietHoursEnabled: true,
        quietHoursEnd: "08:00",
        quietHoursStart: "22:00",
      },
      items: [],
      lastRun: {
        checkedSources: ["email"],
        outcome: "no_reply",
        ranAt: "2027-01-02T08:45:00.000Z",
        runId: "run-1",
        surfacedCount: 0,
      },
      recentRuns: [],
      unreadCount: 0,
    });

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: { listConversations: async () => [] },
        followups: {
          insights: async () => [],
          list: async (filter?: { status?: string }) =>
            filter?.status
              ? followUps.filter((entry) => entry.status === filter.status)
              : followUps,
          log: async (input: { contactName: string; topic: string }) => {
            const next = {
              capturedPhrases: [],
              channel: "email",
              contactName: input.contactName,
              createdAt: "2027-01-02T09:00:00.000Z",
              followUpCount: 0,
              id: `fu-${followUps.length + 1}`,
              lastTouchAt: "2027-01-02T09:00:00.000Z",
              maxFollowUps: 3,
              nextDueAt: "2027-01-05T09:00:00.000Z",
              organisation: "",
              status: "open",
              topic: input.topic,
              updatedAt: "2027-01-02T09:00:00.000Z",
            };
            followUps = [...followUps, next];
            return next;
          },
          update: async (input: { id: string; status?: string }) => {
            followUps = followUps.map((entry) =>
              entry.id === input.id && input.status
                ? { ...entry, status: input.status }
                : entry,
            );
            return followUps.find((entry) => entry.id === input.id);
          },
        },
        proactive: {
          addStandingOrder: async (input: {
            category?: string;
            instruction: string;
            title: string;
          }) => {
            const next = {
              category: input.category ?? "custom",
              createdAt: "2027-01-02T09:00:00.000Z",
              enabled: true,
              id: `so-${standingOrders.length + 1}`,
              instruction: input.instruction,
              quietWhenNothingNew: true as const,
              title: input.title,
              updatedAt: "2027-01-02T09:00:00.000Z",
            };
            standingOrders.push(next);
            return next;
          },
          addWatchedUrl: async () => ({}),
          approveItem: async () => ({}),
          dismissItem: async () => ({}),
          getState: async () => buildProactiveState(),
          onChanged: () => () => undefined,
          removeStandingOrder: async (id: string) => {
            const idx = standingOrders.findIndex((o) => o.id === id);
            if (idx >= 0) standingOrders.splice(idx, 1);
            return true;
          },
          removeWatchedUrl: async () => true,
          runNow: async () => buildProactiveState().lastRun,
          setPaused: async () => buildProactiveState().config,
          snoozeItem: async () => ({}),
          updateConfig: async () => buildProactiveState().config,
          updateStandingOrder: async (input: {
            enabled?: boolean;
            id: string;
          }) => {
            const target = standingOrders.find((o) => o.id === input.id);
            if (target && typeof input.enabled === "boolean") {
              target.enabled = input.enabled;
            }
            return target;
          },
        },
        schedule: {
          list: async () => [],
        },
        skills: {
          approveProposal: async ({ id }: { id: string }) => {
            const target = pendingProposals.find((p) => p.id === id);
            pendingProposals = pendingProposals.filter((p) => p.id !== id);
            return {
              proposal: { ...target, status: "approved" },
              skill: skillsList[0],
            };
          },
          delete: async () => ({ deleted: true, slug: "" }),
          dismissProposal: async (id: string) => {
            pendingProposals = pendingProposals.filter((p) => p.id !== id);
            return { id, status: "dismissed" };
          },
          list: async () => skillsList,
          listProposals: async () => pendingProposals,
          renderPrompt: async () => ({
            canModifyPermissions: false,
            mode: "ask",
            prompt: "Draft weekly marketing updates.",
            skill: skillsList[0],
            trust: "built_in",
          }),
          resetBuiltIn: async () => skillsList[0],
          save: async () => skillsList[0],
          telemetry: async () => [
            {
              editCount: 0,
              lastUsedAt: "2027-01-02T08:00:00.000Z",
              runCount: 4,
              skillName: "weekly-marketing-prep",
            },
          ],
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Automations" }).click();

  // Both Watch settings and Follow-ups start folded away to keep the screen calm
  const watchDetails = page.getByTestId("watch-settings");
  await expect(watchDetails).toBeVisible();
  await expect(watchDetails).not.toHaveAttribute("open", "");

  const followUpsDetails = page.getByTestId("follow-ups-panel");
  await expect(followUpsDetails).toBeVisible();
  await expect(followUpsDetails).not.toHaveAttribute("open", "");

  // Expand Watch settings -> see standing order and add a new plain-English rule
  await watchDetails.locator("summary").click();
  await expect(page.getByTestId("standing-order-row")).toContainText(
    "Revenue pulse",
  );
  await page.getByLabel("Standing order name").fill("Competitor pricing");
  await page
    .getByLabel("Standing order instruction")
    .fill("Alert me only if a competitor changes pricing.");
  await page.getByRole("button", { name: "Add rule" }).click();
  await expect(page.getByTestId("standing-order-row")).toHaveCount(2);

  // Expand Follow-ups -> mark open follow-up as Replied
  await followUpsDetails.locator("summary").click();
  await expect(page.getByTestId("follow-up-row")).toContainText("Sam Taylor");
  await followUpsDetails.getByRole("button", { name: "Replied" }).click();
  await expect(page.getByTestId("follow-up-row")).toHaveCount(0);

  // Switch to Settings -> Skills Studio -> see pending suggestion with diff preview,
  // approve it, and verify the section disappears completely (zero clutter when empty)
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Skills" }).click();
  const proposalsBox = page.getByTestId("skill-proposals");
  await expect(proposalsBox).toBeVisible();
  await expect(proposalsBox).toContainText("Weekly Marketing Prep");
  await expect(proposalsBox).toContainText("plain British English");
  await expect(page.getByText("Used 4×")).toBeVisible();

  await proposalsBox.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByTestId("skill-proposals")).toHaveCount(0);
});
