import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  answerCardPhotoPagesV1,
  answerCardsAsTextV1,
  checkAnswerCardsV1,
  parseAnswerCardsV1,
  wantsProductPicksV1,
} from "../src/main/answer-cards.js";
import { createCardPhotoStoreV1 } from "../src/main/card-photos.js";
import {
  answerForOtherDevicesV1,
  drawnAnswerV1,
  phoneReadableAnswerV1,
} from "../src/main/rich-answer-cards.js";

const block = (value: unknown) =>
  `Here are my picks.\n\n\`\`\`teyrin-cards\n${typeof value === "string" ? value : JSON.stringify(value)}\n\`\`\`\n\nShall I check delivery?`;

const picks = {
  items: [
    {
      badge: "My pick · In stock",
      points: ["12-month warranty", "**UK** keyboard"],
      price: "£520",
      priceNote: "3 × £173.34 interest-free",
      subtitle: "Shop · 16GB",
      title: "Laptop A",
      tone: "green",
      url: "https://www.shop.example/laptop-a?utm_source=x",
    },
    {
      price: "£430",
      title: "Laptop B",
      url: "https://made-up.example/laptop-b",
    },
  ],
  title: "Best picks",
};

test("a card keeps only links to pages the answer used", () => {
  const checked = checkAnswerCardsV1(block(picks), [
    "https://shop.example/laptop-a/",
  ]);
  assert.match(checked, /https:\/\/www\.shop\.example\/laptop-a/u);
  assert.doesNotMatch(checked, /made-up\.example/u);
  assert.match(checked, /Laptop B/u);
  assert.match(checked, /"schemaVersion":1/u);
  assert.match(checked, /Shall I check delivery\?$/u);
  const url = "https://www.shop.example/laptop-a?utm_source=x";
  assert.deepEqual(answerCardPhotoPagesV1(checked), [{ url }]);
  assert.deepEqual(
    answerCardPhotoPagesV1(
      checked,
      new Map([
        ["https://shop.example/other", "https://pictures.example/b"],
        ["https://shop.example/laptop-a", "https://pictures.example/a"],
      ]),
    ),
    [{ photoUrl: "https://pictures.example/a", url }],
  );
  // Nothing is fetched for cards that have not been checked.
  assert.deepEqual(answerCardPhotoPagesV1(block(picks)), []);
});

test("different products on one site are not taken for the same page", () => {
  const checked = checkAnswerCardsV1(
    block({
      items: [{ title: "One", url: "https://shop.example/item?id=1" }],
    }),
    ["https://shop.example/item?id=2"],
  );
  assert.doesNotMatch(checked, /https:/u);
});

test("small slips in the JSON are mended, and a wreck never shows as code", () => {
  const sloppy = parseAnswerCardsV1(
    '{“title”: “Picks”, "items": [{"title": "Kettle", "price": "£30",},]}',
  );
  assert.equal(sloppy?.items[0]?.title, "Kettle");
  assert.equal(sloppy?.title, "Picks");
  assert.equal(parseAnswerCardsV1('[{"name":"Kettle"}]')?.items.length, 1);

  const wreck = checkAnswerCardsV1(
    block('{"items":[{"title":"Kettle","price":'),
    [],
  );
  assert.doesNotMatch(wreck, /```|\{/u);
  assert.match(wreck, /- Kettle/u);
  assert.equal(parseAnswerCardsV1("[1, null]"), undefined);
});

test("unsafe links and over-long text never reach a card", () => {
  const cards = parseAnswerCardsV1(
    JSON.stringify({
      items: [
        { title: "x".repeat(400), url: "javascript:alert(1)" },
        { title: "Plain", url: "http://shop.example/a" },
        { title: "Login", url: "https://user:pass@shop.example/a" },
      ],
    }),
  );
  assert.equal(cards?.items.length, 3);
  assert.ok(cards?.items.every(({ url }) => url === undefined));
  assert.ok((cards?.items[0]?.title.length ?? 999) <= 90);
});

test("a photo needs a page of its own, not a shop's front page", () => {
  const same = "https://review.example/best-kettles";
  const checked = checkAnswerCardsV1(
    block({
      items: [
        { title: "A", url: same },
        { title: "B", url: same },
        { title: "C", url: "https://shop.example/" },
        { title: "D", url: "https://shop.example/d" },
      ],
    }),
    [same, "https://shop.example/", "https://shop.example/d"],
  );
  assert.deepEqual(answerCardPhotoPagesV1(checked), [
    { url: "https://shop.example/d" },
  ]);
});

test("phones get the same facts as text", () => {
  const checked = checkAnswerCardsV1(block(picks), [
    "https://shop.example/laptop-a",
  ]);
  const text = phoneReadableAnswerV1(checked);
  assert.doesNotMatch(text, /```/u);
  assert.match(text, /\*\*\[Laptop A\]\(https:[^)]+\)\*\* – £520/u);
  assert.match(text, /- UK keyboard/u);
  const setup = answerCardsAsTextV1(
    block({
      items: [{ title: "Laptop" }, { title: "Server" }],
      link: "Tailscale",
      linkNote: "Works anywhere",
    }),
  );
  assert.match(setup, /⇅ Tailscale · Works anywhere/u);
});

test("the window can only have photos Teyrin put forward itself", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-card-photos-"));
  const fetched: string[] = [];
  const encryption = {
    decryptString: (value: Buffer) =>
      Buffer.from(value.toString("utf8"), "base64").toString("utf8"),
    encryptString: (value: string) =>
      Buffer.from(Buffer.from(value).toString("base64")),
    isEncryptionAvailable: () => true,
  };
  const make = () =>
    createCardPhotoStoreV1({
      directory,
      encryption,
      fetchPhoto: async (url) => {
        fetched.push(url);
        return url.endsWith("/none")
          ? undefined
          : { bytes: Uint8Array.of(1, 2, 3), contentType: "image/png" };
      },
    });
  try {
    const store = make();
    const page = "https://shop.example/a";
    assert.equal(await store.photo(page), null);
    assert.equal(await store.photo({ url: page }), null);
    assert.deepEqual(fetched, []);

    store.remember([
      { url: page },
      { url: page },
      { url: "https://shop.example/none" },
    ]);
    assert.equal(await store.photo(page), "data:image/png;base64,AQID");
    assert.equal(await store.photo("https://shop.example/none"), null);
    assert.equal(fetched.length, 2);

    // Kept for next time, without the address or the picture in the clear.
    let names = await readdir(directory);
    for (let tries = 0; names.length === 0 && tries < 50; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      names = await readdir(directory);
    }
    assert.equal(names.length, 1);
    assert.doesNotMatch(names[0] ?? "", /shop/u);
    const stored = await readFile(join(directory, names[0] ?? ""), "utf8");
    assert.doesNotMatch(stored, /data:image/u);
    assert.equal(await make().photo(page), "data:image/png;base64,AQID");
    assert.equal(fetched.length, 2);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("shopping and booking questions are told apart from money matters", () => {
  for (const prompt of [
    "What's the best air fryer to buy in the UK for under £100?",
    "Find me a refurbished MacBook in stock",
    "Recommend two dog friendly hotels in Whitby with prices",
    "What's a good gift for my dad, budget around 40 quid",
    "Which laptop should I buy for university?",
    "Gift ideas for my dad who likes gardening, around £30",
  ])
    assert.equal(wantsProductPicksV1(prompt), true, prompt);
  for (const prompt of [
    "How do I descale a kettle?",
    "Should I buy shares in Tesco?",
    "What should I know before buying a house?",
    "Write an email about buying new chairs, what should it say?",
    "How do I deal with a noisy neighbour, what is best?",
    "What is the capital of France?",
  ])
    assert.equal(wantsProductPicksV1(prompt), false, prompt);
});

test("a small difference after the ? never costs a card its button or leaks anything", () => {
  const link = (url: string, used: string[]) =>
    /"url":"([^"]+)"/u.exec(
      checkAnswerCardsV1(block({ items: [{ title: "Kettle", url }] }), used),
    )?.[1];
  // Dropped by the answer.
  assert.equal(
    link("https://shop.example/kettle", ["https://shop.example/kettle?pid=7"]),
    "https://shop.example/kettle",
  );
  // Added by the answer: the page really read is used, not the addition.
  assert.equal(
    link("https://shop.example/kettle?note=private", [
      "https://shop.example/kettle",
    ]),
    "https://shop.example/kettle",
  );
  // Told apart by the query, so not the same thing.
  assert.equal(
    link("https://shop.example/item?id=2", ["https://shop.example/item?id=1"]),
    undefined,
  );
  assert.equal(
    link("https://shop.example/item", [
      "https://shop.example/item?id=1",
      "https://shop.example/item?id=2",
    ]),
    undefined,
  );
  assert.equal(
    link("https://shop.example/?q=private", ["https://shop.example/"]),
    undefined,
  );
});

const chartAnswer =
  'Costs rose.\n\n```teyrin-chart\n{"labels":["2024","2025"],"series":[{"name":"Rent","values":[900,950]}],"title":"Rent","type":"line","unit":"£"}\n```';

test("other devices get readable words and, beside them, the drawn answer", () => {
  assert.deepEqual(answerForOtherDevicesV1("Plain."), { content: "Plain." });
  const sent = answerForOtherDevicesV1(chartAnswer);
  assert.match(sent.content, /\| 2024 \| 900 \|/u);
  assert.equal(sent.richContent, chartAnswer);
  assert.equal(
    drawnAnswerV1(sent.content, sent.richContent),
    chartAnswer,
    "comes back as it was",
  );
  // The drawn version is only believed when it says the same as the words.
  assert.equal(drawnAnswerV1("Costs fell.", chartAnswer), "Costs fell.");
  assert.equal(drawnAnswerV1("Costs fell.", { a: 1 }), "Costs fell.");
});
