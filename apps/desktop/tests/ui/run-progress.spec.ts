import { expect, test, type Page } from "@playwright/test";

type ProgressWindow = {
  __emit: (event: Record<string, unknown>) => void;
  __steered: string[];
};

async function startRun(page: Page, colorScheme: "dark" | "light") {
  await page.emulateMedia({ colorScheme });
  await page.addInitScript(() => {
    const identity = {
      attemptId: "att-1",
      conversationId: "conv-1",
      requestId: "req-1",
      runId: "run-1",
      streamId: "str-1",
      taskId: "task-1",
    };
    const probe = window as unknown as ProgressWindow;
    probe.__steered = [];
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          delete: async () => [],
          getConversation: async () => ({
            id: "conv-1",
            messages: [],
            pinned: false,
            runs: [],
            title: "Progress",
            updatedAt: "2026-12-23T08:00:00.000Z",
          }),
          listConversations: async () => [],
          setPinned: async () => ({}),
          steer: async (_runId: string, note: string) => {
            probe.__steered.push(note);
            return true;
          },
          start: async (_input: unknown, onEvent: (event: unknown) => void) => {
            onEvent({ accepted: true, ...identity });
            probe.__emit = (chatEvent) => onEvent({ ...identity, chatEvent });
            return {
              dispose: () => undefined,
              identity,
              stop: async () => true,
            };
          },
        },
      },
    });
  });
  await page.goto("/");
  await page.getByLabel("Message Teyrin").fill("Add a settings page");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByTestId("working-status")).toBeVisible();
}

const emit = (page: Page, event: Record<string, unknown>) =>
  page.evaluate(
    (value) => (window as unknown as ProgressWindow).__emit(value),
    event,
  );

const plan = (statuses: readonly string[]) => ({
  toolProgress: {
    argsPreview: JSON.stringify({
      steps: ["Read the code", "Add the page", "Check it"].map(
        (title, index) => ({ status: statuses[index], title }),
      ),
    }),
    id: `plan-${statuses.join("-")}`,
    label: "Updating the plan…",
    phase: "completed",
    round: 1,
    status: "completed",
    toolName: "plan.update",
  },
  type: "chat.tool_progress",
});

/**
 * Whether an element's words can really be told apart from what is behind
 * them. An undefined colour computes to transparent, and every text assertion
 * still passes, so this looks at the pixels.
 */
async function distinctPixels(page: Page, selector: string): Promise<number> {
  const shot = await page.locator(selector).first().screenshot();
  return page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    const luma = (at: number) =>
      0.2126 * data[at]! + 0.7152 * data[at + 1]! + 0.0722 * data[at + 2]!;
    const background = luma(0);
    let count = 0;
    for (let at = 0; at < data.length; at += 4) {
      if (Math.abs(luma(at) - background) > 60) count += 1;
    }
    return count;
  }, shot.toString("base64"));
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`a run always says what it is doing, in visible text (${colorScheme})`, async ({
    page,
  }) => {
    await startRun(page, colorScheme);
    const status = page.getByTestId("working-status");
    await expect(status).toContainText(/Waiting for/u);
    expect(
      await distinctPixels(page, ".working-status__label"),
    ).toBeGreaterThan(40);

    // The long quiet stretch: the model writing something out in full.
    await emit(page, {
      draft: { characters: 1_440, toolName: "documents.create" },
      type: "chat.tool_draft",
    });
    await expect(status).toContainText(
      "Writing the document · about 240 words",
    );

    await emit(page, plan(["in_progress", "pending", "pending"]));
    const card = page.getByTestId("live-plan");
    await expect(card).toContainText("0 of 3 done");
    await emit(page, plan(["done", "in_progress", "pending"]));
    await expect(card).toContainText("1 of 3 done");
    await expect(card.locator(".live-plan__step--in_progress")).toContainText(
      "Add the page",
    );
    for (const step of ["done", "in_progress", "pending"]) {
      expect(
        await distinctPixels(
          page,
          `.live-plan__step--${step} .live-plan__text`,
        ),
      ).toBeGreaterThan(20);
    }

    const running = (detail: string) => ({
      toolProgress: {
        argsPreview: '{"command":"npx vitest run"}',
        detail,
        id: "call-test",
        label: "Running a command…",
        phase: "running",
        round: 2,
        status: "running",
        toolName: "code.run",
      },
      type: "chat.tool_progress",
    });
    await emit(page, running("1 of 12 tests"));
    await emit(page, running("7 of 12 tests"));
    await expect(status).toContainText("Running tests · 7 of 12 tests");
    // Plan updates are drawn as the plan, never counted as work.
    await expect(status).toContainText("1 step");
    await expect(page.locator(".tool-step-card")).toBeHidden();
    await status.click();
    await expect(page.locator(".tool-step-card")).toBeVisible();
  });
}

test("the message box steers a running reply, with no second box", async ({
  page,
}) => {
  await startRun(page, "light");
  await expect(page.getByRole("textbox")).toHaveCount(1);
  const box = page.getByLabel("Message Teyrin");
  await box.fill("Keep it small");
  await box.press("Enter");
  await expect(page.getByText("Added. It will be used")).toBeVisible();
  await expect(box).toHaveValue("");
  expect(
    await page.evaluate(() => (window as unknown as ProgressWindow).__steered),
  ).toEqual(["Keep it small"]);
});
