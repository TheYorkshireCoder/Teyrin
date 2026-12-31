import { expect, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";

test("a ChatGPT export zip is read as soon as it is chosen", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const calls: unknown[] = [];
    (window as unknown as { __imports: unknown[] }).__imports = calls;
    (window as unknown as { teyrin: unknown }).teyrin = {
      chatHistory: {
        commit: async (input: unknown) => {
          calls.push(input);
          return { conversationsImported: 1, messagesImported: 2, skipped: 3 };
        },
        preview: async () => ({
          conversationCount: 1,
          messageCount: 2,
          source: "chatgpt",
        }),
      },
    };
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Backup & Data" }).click();
  await page.getByLabel("Choose a ChatGPT or Claude export").setInputFiles({
    buffer: Buffer.from(
      zipSync({ "conversations.json": strToU8('[{"title":"Hello"}]') }),
    ),
    mimeType: "application/zip",
    name: "export.zip",
  });
  const preview = page.getByRole("region", { name: "Import preview" });
  await expect(preview).toContainText("ChatGPT");
  await preview.getByRole("button", { name: "Import chats" }).click();
  await expect(
    page.getByText("Brought in 1 chat (2 messages). 3 were already here."),
  ).toBeVisible();
});
