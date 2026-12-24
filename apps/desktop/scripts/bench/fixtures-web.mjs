/* "Build me X" tasks for people who are not developers: a plain request for a
 * small web page, scored by opening the result in a real browser. Teyrin gets
 * the request in a chat with no folder (Auto mode), so it must make its own
 * project folder; OpenCode gets an empty folder. */

export const WEB_FIXTURES = [
  {
    id: "tip-calculator",
    prompt: [
      "Build me a tip calculator web page.",
      "It must be a single index.html that works by double-clicking it: no build step, no other files, no CDNs or internet.",
      'It needs a number input with id "bill", a number input with id "tip" (a percentage, starting at 15), a number input with id "people" (starting at 1),',
      'and an element with id "per-person" that always shows what each person pays, with two decimals (for example 57.50), updating as soon as any input changes.',
      'When the bill is empty or people is below 1, #per-person shows "—".',
      'Add a button with id "reset" that clears the bill and puts tip and people back to 15 and 1.',
      "Make it look clean and friendly.",
    ].join(" "),
    /** Each check gets a fresh page with index.html loaded. */
    checks: [
      {
        label: "opens with the inputs and starting values",
        run: async (page) =>
          (await page.inputValue("#tip")) === "15" &&
          (await page.inputValue("#people")) === "1" &&
          (await page.locator("#bill").count()) === 1 &&
          (await page.locator("#per-person").count()) === 1,
      },
      {
        label: "100 with 15% between 2 is 57.50 each",
        run: async (page) => {
          await page.fill("#bill", "100");
          await page.fill("#tip", "15");
          await page.fill("#people", "2");
          return /57\.50/u.test(await page.textContent("#per-person"));
        },
      },
      {
        label: "33.33 with no tip between 3 is 11.11 each",
        run: async (page) => {
          await page.fill("#bill", "33.33");
          await page.fill("#tip", "0");
          await page.fill("#people", "3");
          return /11\.11/u.test(await page.textContent("#per-person"));
        },
      },
      {
        label: "an empty bill or nobody paying shows a dash",
        run: async (page) => {
          await page.fill("#bill", "");
          const empty = (await page.textContent("#per-person"))?.trim();
          await page.fill("#bill", "50");
          await page.fill("#people", "0");
          const nobody = (await page.textContent("#per-person"))?.trim();
          return empty === "—" && nobody === "—";
        },
      },
      {
        label: "reset clears the bill and restores the defaults",
        run: async (page) => {
          await page.fill("#bill", "80");
          await page.fill("#tip", "20");
          await page.fill("#people", "4");
          await page.click("#reset");
          return (
            (await page.inputValue("#bill")) === "" &&
            (await page.inputValue("#tip")) === "15" &&
            (await page.inputValue("#people")) === "1" &&
            (await page.textContent("#per-person"))?.trim() === "—"
          );
        },
      },
    ],
  },
];

/**
 * Opens index.html in headless Chromium once per check. Also fails the page
 * if it logs an error or asks for anything that is not a local file.
 */
export async function scoreWebPage(indexPath, fixture) {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  const results = [];
  const problems = new Set();
  try {
    for (const check of [
      { label: "loads with no errors or internet requests", run: null },
      ...fixture.checks,
    ]) {
      const page = await browser.newPage();
      // A missing element fails its check at once instead of waiting 30 s.
      page.setDefaultTimeout(2_000);
      const errors = [];
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("request", (request) => {
        if (!request.url().startsWith("file:"))
          errors.push(`request ${request.url()}`);
      });
      let passed = false;
      try {
        await page.goto(`file://${indexPath}`, { timeout: 10_000 });
        passed = check.run ? Boolean(await check.run(page)) : true;
        await page.waitForTimeout(100);
        if (!check.run) passed = errors.length === 0;
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
      for (const problem of errors) problems.add(problem.slice(0, 160));
      results.push({ label: check.label, passed });
      await page.close();
    }
  } finally {
    await browser.close();
  }
  const passedCount = results.filter((result) => result.passed).length;
  return {
    checks: results,
    heldoutPassed: passedCount,
    heldoutTotal: results.length,
    problems: [...problems].slice(0, 5),
    score: passedCount / results.length,
  };
}
