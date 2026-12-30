import { expect, test } from "@playwright/test";

type NoticePayload = {
  readonly action?: "added" | "removed" | "updated";
  readonly conversationId?: string;
  readonly kind: "ask_sensitive" | "saved";
  readonly messageHash?: string;
  readonly pendingId?: string;
  readonly reason?: string;
  readonly recordId?: string;
  readonly supersededIds?: readonly string[];
  readonly text: string;
};

type MemoryProbeWindow = {
  __crossProjectCalls: { readonly enable: boolean }[];
  __emitMemoryNotice: (notice: NoticePayload) => void;
  __respondPendingCalls: {
    readonly decision: "accept" | "dismiss";
    readonly pendingId: string;
  }[];
  __undoCalls: {
    readonly conversationId?: string;
    readonly messageHash?: string;
    readonly recordId: string;
    readonly restore?: boolean;
  }[];
};

test("Saved · Undo inline notice calls memory.undo, transitions to Undone, and shows restored count", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const probe = window as unknown as MemoryProbeWindow;
    const noticeListeners: ((notice: NoticePayload) => void)[] = [];
    probe.__undoCalls = [];
    probe.__respondPendingCalls = [];
    probe.__crossProjectCalls = [];
    probe.__emitMemoryNotice = (notice: NoticePayload) => {
      for (const listener of noticeListeners) listener(notice);
    };

    const conv = {
      id: "conv_main",
      messages: [
        { content: "I live in York now.", id: "u1", role: "user" },
        {
          content: "Got it — noted that you live in York.",
          id: "a1",
          role: "assistant",
          runId: "run_1",
        },
      ],
      pinned: false,
      runs: [
        {
          artifacts: [],
          assistantMessageId: "a1",
          attemptId: "att_1",
          citations: [],
          memorySaved: [
            {
              action: "updated",
              messageHash: "hash_york_1",
              recordId: "mem_york",
              scope: "user_private",
              supersededIds: ["mem_leeds"],
              text: "You live in York.",
            },
          ],
          requestId: "req_1",
          runId: "run_1",
          status: "completed",
          streamId: "str_1",
          taskId: "tsk_1",
          userMessageId: "u1",
        },
      ],
      title: "Moving house",
      updatedAt: "2026-12-30T10:00:00.000Z",
    };

    const baseMemoryState = {
      automaticMemoryPreference: "on" as const,
      averageConfidence: 0.95,
      candidates: 0,
      conflicts: [],
      crossProjectRecall: true,
      eventChainValid: true,
      items: [],
      semanticIndex: {
        backend: "local-semantic" as const,
        conversationVectors: 0,
        memoryVectors: 1,
        modelId: "local",
      },
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          getConversation: async () => structuredClone(conv),
          listConversations: async () => [structuredClone(conv)],
        },
        memory: {
          getState: async () => baseMemoryState,
          listPending: async () => [],
          onMemoryNotice: (listener: (notice: NoticePayload) => void) => {
            noticeListeners.push(listener);
            return () => undefined;
          },
          undo: async (input: {
            readonly conversationId?: string;
            readonly messageHash?: string;
            readonly recordId: string;
          }) => {
            probe.__undoCalls.push(input);
            return {
              deletedId: input.recordId,
              memoryState: baseMemoryState,
              restoredIds: input.recordId === "mem_york" ? ["mem_leeds"] : [],
            };
          },
        },
        provider: {
          getState: async () => ({
            configured: true,
            profiles: [],
            researchProfiles: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByText("Moving house").first().click();
  await expect(
    page.getByText("Got it — noted that you live in York."),
  ).toBeVisible();

  const yorkChip = page
    .getByTestId("memory-saved-chip")
    .filter({ hasText: "You live in York." });
  await expect(yorkChip).toBeVisible();
  await expect(yorkChip).toContainText("Saved · Undo");

  // Emit a live background extraction "saved" notice as well
  await page.evaluate(() => {
    const probe = window as unknown as MemoryProbeWindow;
    probe.__emitMemoryNotice({
      action: "added",
      conversationId: "conv_main",
      kind: "saved",
      messageHash: "hash_dog_1",
      recordId: "mem_dog",
      text: "You have a dog called Biscuit.",
    });
  });

  // Multiple saved items collapse into "Saved (2) · Undo"; expand to inspect both
  const summaryBtn = page.getByRole("button", { name: /Saved \(2\) · Undo/u });
  await expect(summaryBtn).toBeVisible();
  await summaryBtn.click();

  const dogChip = page
    .getByTestId("memory-saved-chip")
    .filter({ hasText: "You have a dog called Biscuit." });
  await expect(dogChip).toBeVisible();
  await dogChip.getByRole("button", { name: "Undo" }).click();

  const dogUndone = page
    .getByTestId("memory-saved-chip-undone")
    .filter({ hasText: "You have a dog called Biscuit." });
  await expect(dogUndone).toContainText("Undone");
  await expect(dogUndone.getByTestId("memory-restored-count")).toHaveCount(0);

  // Undo the superseded update ("You live in York.") and verify restored count appears
  await yorkChip.getByRole("button", { name: "Undo" }).click();
  const yorkUndone = page
    .getByTestId("memory-saved-chip-undone")
    .filter({ hasText: "You live in York." });
  await expect(yorkUndone).toContainText("Undone");
  await expect(yorkUndone.getByTestId("memory-restored-count")).toHaveText(
    "Restored 1 replaced memory",
  );

  // A fact Teyrin removed can be kept with one click
  await page.evaluate(() => {
    (window as unknown as MemoryProbeWindow).__emitMemoryNotice({
      action: "removed",
      conversationId: "conv_main",
      kind: "saved",
      messageHash: "hash_cat_1",
      recordId: "mem_cat",
      text: "You have a cat called Mog.",
    });
  });
  const catChip = page
    .getByTestId("memory-saved-chip")
    .filter({ hasText: "You have a cat called Mog." });
  await expect(catChip).toContainText("Removed · Undo");
  await expect(catChip.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await catChip.getByRole("button", { name: "Undo" }).click();
  await expect(
    page
      .getByTestId("memory-saved-chip-undone")
      .filter({ hasText: "You have a cat called Mog." }),
  ).toContainText("Kept");

  const undoCalls = await page.evaluate(
    () => (window as unknown as MemoryProbeWindow).__undoCalls,
  );
  expect(undoCalls).toEqual([
    {
      conversationId: "conv_main",
      messageHash: "hash_dog_1",
      recordId: "mem_dog",
    },
    {
      conversationId: "conv_main",
      messageHash: "hash_york_1",
      recordId: "mem_york",
    },
    {
      conversationId: "conv_main",
      messageHash: "hash_cat_1",
      recordId: "mem_cat",
      restore: true,
    },
  ]);
});

test("Remember this? inline sensitive card handles Remember (accept) and Don't save (dismiss)", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const probe = window as unknown as MemoryProbeWindow;
    const noticeListeners: ((notice: NoticePayload) => void)[] = [];
    probe.__respondPendingCalls = [];
    probe.__undoCalls = [];
    probe.__crossProjectCalls = [];
    probe.__emitMemoryNotice = (notice: NoticePayload) => {
      for (const listener of noticeListeners) listener(notice);
    };

    const conv = {
      id: "conv_health",
      messages: [
        {
          content: "I'm a type 1 diabetic and my daughter is allergic to nuts.",
          id: "u1",
          role: "user",
        },
        {
          content: "Thanks for letting me know — here are safe snack ideas.",
          id: "a1",
          role: "assistant",
        },
      ],
      pinned: false,
      runs: [],
      title: "Family snacks",
      updatedAt: "2026-12-30T10:15:00.000Z",
    };

    const baseMemoryState = {
      automaticMemoryPreference: "on" as const,
      averageConfidence: 0.95,
      candidates: 0,
      conflicts: [],
      crossProjectRecall: true,
      eventChainValid: true,
      items: [],
      semanticIndex: {
        backend: "local-semantic" as const,
        conversationVectors: 0,
        memoryVectors: 0,
        modelId: "local",
      },
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          getConversation: async () => structuredClone(conv),
          listConversations: async () => [structuredClone(conv)],
        },
        memory: {
          getState: async () => baseMemoryState,
          listPending: async () => [],
          onMemoryNotice: (listener: (notice: NoticePayload) => void) => {
            noticeListeners.push(listener);
            return () => undefined;
          },
          respondPending: async (input: {
            readonly decision: "accept" | "dismiss";
            readonly pendingId: string;
          }) => {
            probe.__respondPendingCalls.push(input);
            return {
              memoryState: baseMemoryState,
              ...(input.decision === "accept"
                ? { recordId: "mem_diabetes_accepted" }
                : {}),
            };
          },
        },
        provider: {
          getState: async () => ({
            configured: true,
            profiles: [],
            researchProfiles: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByText("Family snacks").first().click();
  await expect(
    page.getByText("Thanks for letting me know — here are safe snack ideas."),
  ).toBeVisible();

  await page.evaluate(() => {
    const probe = window as unknown as MemoryProbeWindow;
    probe.__emitMemoryNotice({
      conversationId: "conv_health",
      kind: "ask_sensitive",
      messageHash: "hash_sens_1",
      pendingId: "pend_diabetes",
      reason: "Health condition",
      text: "You have type 1 diabetes.",
    });
    probe.__emitMemoryNotice({
      conversationId: "conv_health",
      kind: "ask_sensitive",
      messageHash: "hash_sens_2",
      pendingId: "pend_nuts",
      reason: "Family allergy",
      text: "Your daughter is allergic to nuts.",
    });
  });

  const nutsCard = page
    .getByTestId("memory-sensitive-card")
    .filter({ hasText: "Your daughter is allergic to nuts." });
  const diabetesCard = page
    .getByTestId("memory-sensitive-card")
    .filter({ hasText: "You have type 1 diabetes." });

  await expect(nutsCard).toContainText("Remember this?");
  await expect(diabetesCard).toContainText("Remember this?");

  // Dismiss ("Don't save") removes the card cleanly without creating a saved chip
  await nutsCard.getByRole("button", { name: "Don't save" }).click();
  await expect(nutsCard).toHaveCount(0);
  await expect(
    page
      .getByTestId("memory-saved-chip")
      .filter({ hasText: "Your daughter is allergic to nuts." }),
  ).toHaveCount(0);

  // Accept ("Remember") commits the sensitive memory and transitions to Saved · Undo
  await diabetesCard.getByRole("button", { name: "Remember" }).click();
  await expect(diabetesCard).toHaveCount(0);
  const committedChip = page
    .getByTestId("memory-saved-chip")
    .filter({ hasText: "You have type 1 diabetes." });
  await expect(committedChip).toBeVisible();
  await expect(committedChip).toContainText("Saved · Undo");

  const calls = await page.evaluate(
    () => (window as unknown as MemoryProbeWindow).__respondPendingCalls,
  );
  expect(calls).toEqual([
    { decision: "dismiss", pendingId: "pend_nuts" },
    { decision: "accept", pendingId: "pend_diabetes" },
  ]);
});

test("Used: <shortLabel> pill shows source chat title, date, project badge, and jumps to source chat", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const sourceConv = {
      id: "conv_gp_notes",
      messages: [
        {
          content: "Remember I have a penicillin allergy from last winter.",
          id: "u_src_1",
          role: "user",
        },
        {
          content: "Saved — I will keep your penicillin allergy in mind.",
          id: "a_src_1",
          role: "assistant",
        },
      ],
      pinned: false,
      runs: [],
      title: "GP clinic notes",
      updatedAt: "2026-12-15T10:00:00.000Z",
    };

    const currentConv = {
      id: "conv_antibiotics",
      messages: [
        {
          content: "Which questions should I ask the pharmacist?",
          id: "u1",
          role: "user",
        },
        {
          content:
            "Remind the pharmacist about your penicillin allergy before taking any beta-lactam antibiotic.",
          id: "a1",
          role: "assistant",
          runId: "run_single",
        },
        {
          content: "And what port did we pick for the local API?",
          id: "u2",
          role: "user",
        },
        {
          content: "You agreed on port 8472 in Backend API.",
          id: "a2",
          role: "assistant",
          runId: "run_multi",
        },
      ],
      pinned: false,
      runs: [
        {
          artifacts: [],
          assistantMessageId: "a1",
          attemptId: "att_single",
          citations: [],
          memoryUsed: [
            {
              pinned: true,
              recordId: "mem_penicillin",
              scope: "user_private",
              shortLabel: "your penicillin allergy",
              sourceConversationId: "conv_gp_notes",
              sourceConversationTitle: "GP clinic notes",
              sourceDate: "2026-12-15T10:00:00.000Z",
              text: "You have a penicillin allergy.",
            },
          ],
          requestId: "req_single",
          runId: "run_single",
          status: "completed",
          streamId: "str_single",
          taskId: "tsk_single",
          userMessageId: "u1",
        },
        {
          artifacts: [],
          assistantMessageId: "a2",
          attemptId: "att_multi",
          citations: [],
          memoryUsed: [
            {
              recordId: "mem_penicillin",
              scope: "user_private",
              shortLabel: "your allergy",
              sourceConversationId: "conv_gp_notes",
              sourceConversationTitle: "GP clinic notes",
              sourceDate: "2026-12-15",
              text: "You have a penicillin allergy.",
            },
            {
              projectName: "Backend API",
              recordId: "mem_port",
              scope: "workspace_private",
              shortLabel: "port 8472",
              sourceConversationId: "conv_gp_notes",
              sourceConversationTitle: "API architecture",
              sourceDate: "2026-12-20",
              text: "Local service runs on port 8472.",
            },
            {
              recordId: "mem_york",
              scope: "user_private",
              shortLabel: "your home in York",
              text: "You live in York.",
            },
          ],
          requestId: "req_multi",
          runId: "run_multi",
          status: "completed",
          streamId: "str_multi",
          taskId: "tsk_multi",
          userMessageId: "u2",
        },
      ],
      title: "Pharmacist check",
      updatedAt: "2026-12-30T11:00:00.000Z",
    };

    const byId: Record<string, typeof currentConv | typeof sourceConv> = {
      [currentConv.id]: currentConv,
      [sourceConv.id]: sourceConv,
    };

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          getConversation: async (id: string) =>
            structuredClone(byId[id] ?? currentConv),
          listConversations: async () => [
            structuredClone(currentConv),
            structuredClone(sourceConv),
          ],
        },
        memory: {
          forget: async () => ({}),
          getState: async () => ({
            automaticMemoryPreference: "on",
            averageConfidence: 0.9,
            candidates: 0,
            conflicts: [],
            crossProjectRecall: true,
            eventChainValid: true,
            items: [],
            semanticIndex: {
              backend: "local-semantic",
              conversationVectors: 0,
              memoryVectors: 3,
              modelId: "local",
            },
          }),
          listPending: async () => [],
          setPinned: async () => ({}),
        },
        provider: {
          getState: async () => ({
            configured: true,
            profiles: [],
            researchProfiles: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  await page.getByText("Pharmacist check").first().click();

  const singlePill = page.getByRole("button", {
    name: "Used: your penicillin allergy",
  });
  const multiPill = page.getByRole("button", {
    name: "Used: your allergy +2",
  });
  await expect(singlePill).toBeVisible();
  await expect(multiPill).toBeVisible();

  // Expand multi-memory pill to verify project badge
  await multiPill.click();
  await expect(
    page
      .getByTestId("memory-used-project-badge")
      .filter({ hasText: "Backend API" }),
  ).toBeVisible();
  await multiPill.click();

  // Expand single-memory pill to verify source chat attribution, date, and jump click
  await singlePill.click();
  const panel = page.getByTestId("memory-used-panel");
  await expect(panel).toBeVisible();
  await expect(
    panel.getByTestId("memory-used-source-attribution"),
  ).toContainText('From "GP clinic notes" · 15 Dec 2026');

  await panel.getByTestId("memory-used-open-source-chat").click();
  await expect(
    page.getByText("Saved — I will keep your penicillin allergy in mind."),
  ).toBeVisible();
});

for (const choice of [
  { buttonLabel: "Turn on", expectedEnable: true },
  { buttonLabel: "Keep separate", expectedEnable: false },
] as const) {
  test(`one-time cross-project recall banner handles "${choice.buttonLabel}"`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const probe = window as unknown as MemoryProbeWindow;
      probe.__crossProjectCalls = [];
      let memoryState = {
        automaticMemoryPreference: "on" as const,
        averageConfidence: 0.9,
        candidates: 0,
        conflicts: [],
        crossProjectRecall: false,
        crossProjectRecallPromptPending: true,
        eventChainValid: true,
        items: [],
        semanticIndex: {
          backend: "local-semantic" as const,
          conversationVectors: 2,
          memoryVectors: 4,
          modelId: "local",
        },
      };

      Object.defineProperty(window, "teyrin", {
        configurable: true,
        value: {
          about: { get: async () => ({ crashes: 0, version: "0.10.29" }) },
          chat: {
            getConversation: async () => ({
              id: "c1",
              messages: [],
              pinned: false,
              runs: [],
              title: "Chat",
              updatedAt: "2026-12-30T10:00:00.000Z",
            }),
            listConversations: async () => [],
          },
          memory: {
            getGlobalInstructions: async () => "",
            getState: async () => memoryState,
            respondCrossProjectPrompt: async (input: {
              readonly enable: boolean;
            }) => {
              probe.__crossProjectCalls.push(input);
              memoryState = {
                ...memoryState,
                crossProjectRecall: input.enable,
                crossProjectRecallPromptPending: false,
              };
              return memoryState;
            },
            setCrossProjectRecall: async (enabled: boolean) => {
              memoryState = { ...memoryState, crossProjectRecall: enabled };
              return memoryState;
            },
          },
          provider: {
            getState: async () => ({
              configured: true,
              profiles: [],
              researchProfiles: [],
            }),
          },
        },
      });
    });

    await page.goto("/");
    await page.getByRole("button", { exact: true, name: "Settings" }).click();
    await page.getByRole("tab", { name: "Memory" }).click();

    const banner = page.getByTestId("cross-project-recall-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(
      "Search past chats across all projects?",
    );

    await banner.getByRole("button", { name: choice.buttonLabel }).click();
    await expect(banner).toHaveCount(0);

    const calls = await page.evaluate(
      () => (window as unknown as MemoryProbeWindow).__crossProjectCalls,
    );
    expect(calls).toEqual([{ enable: choice.expectedEnable }]);

    const recallSwitch = page.getByRole("switch", {
      name: "Use past chats from every project",
    });
    if (choice.expectedEnable) {
      await expect(recallSwitch).toBeChecked();
    } else {
      await expect(recallSwitch).not.toBeChecked();
    }
  });
}
