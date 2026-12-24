import assert from "node:assert/strict";
import test from "node:test";

import {
  guardPrivateDetails,
  hidePrivateDetails,
  parsePrivateDetail,
  privateDetailId,
  privateDetailsNote,
  privateDetailView,
  rememberFilledSite,
  requestedDetail,
} from "../src/main/private-details.js";

const passport = { label: "Passport number", value: "94-82 QX 7731" };
const address = { label: "Home address", value: "4 Mill Lane, Otley" };
const details = [passport, address];

test("a saved value is blanked out however a page writes it", () => {
  for (const shown of [
    "94-82 QX 7731",
    "9482QX7731",
    "94 82 qx 7731",
    "/found?q=94-82+QX+7731&x=1",
    "/found?q=94-82%20QX%207731",
    "94\n82 QX\n7731",
  ]) {
    const hidden = hidePrivateDetails(`Before ${shown} after`, details);
    assert.match(hidden, /\[private: Passport number\]/u, shown);
    assert.doesNotMatch(hidden, /7731/u, shown);
    assert.match(hidden, /^Before .*after$/su);
  }
  assert.equal(
    hidePrivateDetails("4%20Mill%20Lane%2C%20Otley", details),
    "[private: Home address]",
  );
  // Only the whole value: ordinary words and longer numbers are left alone.
  for (const plain of ["Mill Lane is closed", "19482QX77310", "Nothing here"])
    assert.equal(hidePrivateDetails(plain, details), plain);
  const started = performance.now();
  hidePrivateDetails("9-4-8-2 ".repeat(20_000), details);
  assert.ok(performance.now() - started < 1_000);
});

test("the model is told names only, and must use one as a whole field", () => {
  const note = privateDetailsNote(details);
  assert.match(note, /\{\{private:passport_number\}\}/u);
  assert.doesNotMatch(note, /7731|Mill/u);
  assert.equal(privateDetailsNote([]), "");
  assert.equal(
    requestedDetail(" {{private:Passport number}} ", details),
    passport,
  );
  assert.equal(requestedDetail("Ada", details), undefined);
  assert.throws(
    () => requestedDetail("x {{private:passport_number}}", details),
    /whole of a field/u,
  );
  assert.throws(() => requestedDetail("{{private:pet}}", []), /Settings/u);
  assert.equal(privateDetailId("  Café № "), "café_no");
});

test("Settings shows a hint, and passwords and cards are turned away", () => {
  assert.deepEqual(
    parsePrivateDetail({ label: " Passport number ", value: passport.value }),
    passport,
  );
  assert.deepEqual(privateDetailView(passport), {
    hint: "••••31",
    label: "Passport number",
  });
  assert.equal(privateDetailView({ label: "Ref", value: "A123" }).hint, "••••");
  for (const refused of [
    { label: "Bank password", value: "correct horse" },
    { label: "Card", value: "4242 4242 4242 4242" },
    { label: "", value: "12345" },
    { label: "Short", value: "1-2" },
    { label: "Long", value: "x".repeat(501) },
    undefined,
  ])
    assert.throws(() => parsePrivateDetail(refused), TypeError);
});

test("no picture is taken of a page that may show a detail", async () => {
  let page = "Welcome";
  let url = "https://shop.example/a";
  let active = true;
  const browser = {
    getState: () => ({ active, url }),
    readPage: async () => ({ text: page }),
  };
  const taken: string[] = [];
  const tools = guardPrivateDetails(
    ["browser.screenshot", "computer.screenshot", "computer.click"].map(
      (name) =>
        ({
          execute: async () => {
            taken.push(name);
            return {
              content: `Passport 9482QX7731`,
              images: [{ type: "image" }],
              status: "success",
            };
          },
          name,
        }) as never,
    ),
    () => browser,
    () => details,
  );
  const run = (name: string) =>
    tools.find((tool) => tool.name === name)!.execute({}, undefined);
  const ordinary = await run("browser.screenshot");
  assert.equal(ordinary.images?.length, 1);
  assert.equal(ordinary.content, "Passport [private: Passport number]");

  page = "Your passport: 94 82 QX 7731";
  assert.equal((await run("browser.screenshot")).status, "error");
  page = "Welcome";
  rememberFilledSite(browser, "https://shop.example");
  assert.equal((await run("browser.screenshot")).status, "error");
  assert.equal((await run("computer.screenshot")).status, "error");
  assert.equal((await run("computer.click")).images, undefined);
  url = "https://news.example/";
  assert.equal((await run("browser.screenshot")).status, "success");
  active = false;
  assert.equal((await run("computer.screenshot")).status, "success");
  assert.ok(taken.length > 0);
});
