import { expect, test } from "@playwright/test";

test("Settings offers three browsers and walks through connecting Chrome", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let place = "pane";
    let listener: ((state: unknown) => void) | undefined;
    const calls: string[] = [];
    Object.assign(window, {
      __calls: calls,
      __connect: () => listener?.({ connected: true }),
    });
    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        browserChrome: {
          copyCode: async () => void calls.push("copy"),
          disconnect: async () => void calls.push("disconnect"),
          getState: async () => ({ connected: false }),
          onChanged: (next: (state: unknown) => void) => {
            listener = next;
            return () => undefined;
          },
          showExtension: async () => void calls.push("show"),
        },
        browserControl: {
          clearProfile: async () => undefined,
          getSettings: async () => ({ place }),
          setSettings: async (next: { place: string }) => {
            place = next.place;
            calls.push(place);
            return { place };
          },
        },
      },
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: /Safety|Permissions/u }).click();
  const card = page.getByRole("region", { name: "Browser", exact: true });
  await expect(card.getByLabel(/Inside Teyrin/u)).toBeChecked();
  await card.getByLabel(/Your own Chrome/u).check();
  await card.getByRole("button", { name: "Show me the folder" }).click();
  await card.getByRole("button", { name: "Copy the code" }).click();
  await expect(card.getByRole("button", { name: "Copied" })).toBeVisible();
  await page.evaluate(() =>
    (window as unknown as { __connect(): void }).__connect(),
  );
  await expect(card.getByText("Connected to your Chrome.")).toBeVisible();
  await card.getByRole("button", { name: "Disconnect" }).click();
  expect(
    await page.evaluate(
      () => (window as unknown as { __calls: string[] }).__calls,
    ),
  ).toEqual(["chrome", "show", "copy", "disconnect"]);
});
