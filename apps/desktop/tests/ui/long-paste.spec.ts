import { expect, test } from "@playwright/test";

test("a long paste is attached as a text file and an over-limit message cannot be sent", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const pastedTextCalls: { name?: string; text: string }[] = [];
    (window as unknown as Record<string, unknown>).__pastedTextCalls =
      pastedTextCalls;
    const attached = {
      fileId: "file-paste-1",
      displayName: "Pasted text.txt",
      mediaType: "text/plain",
      destination: "chat_only",
      extractionStatus: "extracted",
      extractionSummary: "14 KB",
      sizeBytes: 14_000,
      status: "ready",
      createdAt: "2026-12-02T08:00:00.000Z",
      updatedAt: "2026-12-02T08:00:00.000Z",
    };
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        files: {
          list: async () => (pastedTextCalls.length > 0 ? [attached] : []),
          delete: async () => attached,
          import: async () => ({ status: "cancelled" }),
          importDropped: async () => {
            throw new TypeError("Drop a file from disk.");
          },
          importPastedText: async (input: { name?: string; text: string }) => {
            pastedTextCalls.push(input);
            return {
              conversationId: "conv-paste",
              file: attached,
              status: "imported",
            };
          },
        },
        chat: {
          listConversations: async () => [],
          getConversation: async () => ({
            id: "conv-paste",
            title: "Paste",
            pinned: false,
            updatedAt: "2026-12-02T08:00:00.000Z",
            messages: [],
            runs: [],
          }),
          delete: async () => [],
          setPinned: async () => ({}),
          preflight: async () => ({
            activeFiles: [],
            activeMemoriesCount: 0,
            activeProjectInstructionsCount: 0,
            estimatedCostUsd: 0,
            estimatedTokens: 10,
            routeDisplayName: "Test model",
            supportsVision: false,
            warnings: [],
          }),
        },
      },
    });
  });

  await page.goto("/");
  const composer = page.getByLabel("Message Teyrin");
  await composer.click();
  const longText = "A line of a long pasted log.\n".repeat(400);
  await composer.evaluate((element, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      }),
    );
  }, longText);

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __pastedTextCalls: { name?: string; text: string }[];
            }
          ).__pastedTextCalls.length,
      ),
    )
    .toBe(1);
  const call = await page.evaluate(
    () =>
      (
        window as unknown as {
          __pastedTextCalls: { name?: string; text: string }[];
        }
      ).__pastedTextCalls[0],
  );
  expect(call?.text).toBe(longText);
  expect(call?.name).toMatch(/^Pasted text .+\.txt$/u);
  await expect(composer).toHaveValue("");

  // A typed message over the limit explains itself and cannot be sent.
  await composer.fill("x".repeat(32_001));
  await expect(page.getByText(/the limit is 32,000/u)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Send message" }),
  ).toBeDisabled();
});
