import { expect, test } from "@playwright/test";

type SyncWindow = {
  __chat: {
    messages: { content: string; id: string; role: string }[];
  };
  __sync: () => void;
};

test("an open chat shows what the phone adds and keeps a message that could not be sent", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const probe = window as unknown as SyncWindow;
    const listeners: (() => void)[] = [];
    probe.__sync = () => listeners.forEach((listener) => listener());
    const chat = {
      id: "conv-1",
      messages: [
        { content: "First question", id: "u1", role: "user" },
        { content: "First answer", id: "a1", role: "assistant" },
      ],
      pinned: false,
      runs: [],
      title: "Shared chat",
      updatedAt: "2026-12-29T08:00:00.000Z",
    };
    probe.__chat = chat;
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        chat: {
          delete: async () => [],
          getConversation: async () => structuredClone(chat),
          listConversations: async () => [structuredClone(chat)],
          setPinned: async () => ({}),
          start: async () => {
            throw new Error("This computer could not send it.");
          },
        },
        companion: {
          onSync: (listener: () => void) => {
            listeners.push(listener);
            return () => undefined;
          },
        },
      },
    });
  });
  await page.goto("/");
  await page.getByText("Shared chat").first().click();
  await expect(page.getByText("First answer")).toBeVisible();

  await page.getByLabel("Message Teyrin").fill("Typed on the computer");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(
    page.getByText("This computer could not send it."),
  ).toBeVisible();

  await page.evaluate(() => {
    const probe = window as unknown as SyncWindow;
    probe.__chat.messages.push(
      { content: "Asked on the phone", id: "u2", role: "user" },
      { content: "Answered for the phone", id: "a2", role: "assistant" },
    );
    probe.__sync();
  });
  await expect(page.getByText("Answered for the phone")).toBeVisible();
  await expect(page.getByText("Asked on the phone")).toBeVisible();
  await expect(
    page.getByRole("main").getByText("Typed on the computer"),
  ).toHaveCount(1);
});
