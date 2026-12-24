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
