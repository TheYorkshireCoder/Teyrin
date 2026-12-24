import type { Page } from "@playwright/test";

/** Opens a folder the way a person does: Projects, then the folder's name. */
export async function openFolderPage(page: Page, name: string): Promise<void> {
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Projects" })
    .click();
  const outside = page.getByText(/^Folders outside projects/u);
  const project = page.locator(".project-card__open").first();
  await outside.or(project).first().waitFor();
  if (await outside.isVisible()) await outside.click();
  else await project.click();
  await page.getByTitle(`Open ${name}`, { exact: true }).click();
}

/** Opens the Work Studio of the only project. */
export async function openWorkStudio(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.locator(".project-card__open").first().click();
  const made = page.getByTestId("open-work-studio");
  const more = page.getByRole("button", { name: "More ways to add a file" });
  await made.or(more).first().waitFor();
  if (await made.isVisible()) await made.click();
  else {
    await more.click();
    await page.getByRole("menuitem", { name: /^Open Work Studio/u }).click();
  }
}
