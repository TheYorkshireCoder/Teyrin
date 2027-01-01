import { expect, test } from "@playwright/test";

const CONTENT = [
  "## Migration plan",
  "",
  "> [!TIP]",
  "> Run the dual-write step on a Friday morning.",
  "",
  "> [!WARNING]",
  "> Don't delete the old table yet.",
  "",
  "- [x] Schema drafted",
  "- [ ] Load test",
  "",
  "| Step | Days |",
  "| --- | ---: |",
  "| Schema | 10 |",
  "| Dual-write | 3 |",
  "| Cut-over | 2 |",
  "",
  "```ts",
  ...Array.from({ length: 40 }, (_, index) => `const line${index} = ${index};`),
  "```",
].join("\n");

test("replies show callouts, sortable copyable tables and folded long code, without a stray plan card", async ({
  page,
}) => {
  await page.addInitScript((content) => {
    const copied: string[] = [];
    (window as unknown as { __copied: string[] }).__copied = copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    const conv = {
      id: "conv-rich",
      title: "Billing migration",
      pinned: false,
      updatedAt: "2026-12-03T12:00:00.000Z",
      messages: [
        { role: "user", content: "How should we move billing?" },
        { role: "assistant", content },
      ],
      runs: [],
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          listConversations: async () => [conv],
          getConversation: async () => conv,
          delete: async () => [],
          setPinned: async () => conv,
        },
      },
    });
  }, CONTENT);

  await page.goto("/");
  await page
    .getByRole("button", { name: "Billing migration", exact: true })
    .click();
  const reply = page.locator(".msg--assistant").last();

  await expect(reply.locator(".md-callout--tip")).toContainText("Tip");
  await expect(reply.locator(".md-callout--tip")).toContainText(
    "Friday morning",
  );
  await expect(reply.locator(".md-callout--warning")).toContainText("Warning");
  await expect(reply).not.toContainText("[!TIP]");
  // A checklist under a "plan" heading outside Plan mode stays text.
  await expect(
    reply.getByRole("button", { name: /Approve & Build/u }),
  ).toHaveCount(0);

  const firstCell = reply.locator(".md-table tbody tr td").first();
  await expect(firstCell).toHaveText("Schema");
  await reply.getByRole("button", { name: /^Days/u }).click();
  await expect(firstCell).toHaveText("Cut-over");
  await expect(reply.locator(".md-table th").nth(1)).toHaveAttribute(
    "aria-sort",
    "ascending",
  );
  await reply.getByRole("button", { name: "Copy as CSV" }).click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __copied: string[] }).__copied,
    ),
  ).toEqual(["Step,Days\nCut-over,2\nDual-write,3\nSchema,10"]);

  await expect(reply.locator(".md-code-lang")).toContainText("TypeScript");
  await expect(reply.locator(".md-code-pre")).not.toContainText("line39");
  await reply.getByRole("button", { name: "Show all 40 lines" }).click();
  await expect(reply.locator(".md-code-pre")).toContainText("line39");
});

for (const [name, error] of [
  [
    "now",
    "All your models have reached their limits for now. Add another model in Models & Keys, or try again after your limit resets.",
  ],
  [
    "in an older version",
    "All your models have reached their limits for now. Switch to another model in Models & Keys, let another one see private files, or try again after your limit resets.",
  ],
] as const) {
  test(`a used-up plan is never shown as a privacy pause, as worded ${name}`, async ({
    page,
  }) => {
    await page.addInitScript((message) => {
      const conv = {
        id: "conv-limit",
        messages: [],
        pinned: false,
        runs: [],
        title: "Limit",
        updatedAt: "2026-12-31T12:00:00.000Z",
      };
      Object.defineProperty(window, "teyrin", {
        configurable: true,
        value: {
          chat: {
            delete: async () => [],
            getConversation: async () => conv,
            listConversations: async () => [],
            setPinned: async () => conv,
            start: async (
              _input: unknown,
              onEvent: (event: unknown) => void,
            ) => {
              const identity = {
                attemptId: "att-l-1",
                conversationId: "conv-limit",
                requestId: "req-l-1",
                runId: "run-l-1",
                streamId: "str-l-1",
                taskId: "task-l-1",
              };
              onEvent({ accepted: true, ...identity });
              onEvent({ ...identity, error: message });
              return {
                dispose: () => undefined,
                identity,
                stop: async () => true,
              };
            },
          },
        },
      });
    }, error);
    await page.goto("/");
    await page.locator(".composer-textarea").fill("Name for a cat?");
    await page.keyboard.press("Enter");
    const reply = page.locator(".msg--assistant").last();
    await expect(reply).toContainText("have reached their limits for now");
    await expect(reply).not.toContainText("Paused to protect");
    await expect(
      reply.getByRole("button", { name: "Allow it and try again" }),
    ).toHaveCount(0);
  });
}
