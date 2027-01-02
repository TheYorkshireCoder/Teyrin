import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  answerCardPhotoPagesV1,
  answerCardsAsTextV1,
  checkAnswerCardsV1,
  checkAnswerCardsWithPhotosV1,
  extractPersonalBlockedTokensV1,
  formatAnswerCardAmountV1,
  isSafeGeneralCardPhotoQueryV1,
  parseAnswerCardsV1,
  scaleAnswerCardAmountV1,
  wantsProductPicksV1,
} from "../src/main/answer-cards.js";
import { createCardPhotoStoreV1 } from "../src/main/card-photos.js";
import {
  answerForOtherDevicesV1,
  drawnAnswerV1,
  phoneReadableAnswerV1,
  validateMapCardPayload,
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

test("a card keeps only the exact validated page the answer used", () => {
  const checked = checkAnswerCardsV1(block(picks), [
    "https://shop.example/laptop-a/",
  ]);
  assert.match(checked, /https:\/\/shop\.example\/laptop-a\//u);
  assert.doesNotMatch(checked, /made-up\.example|utm_source|www\.shop/u);
  assert.match(checked, /Laptop B/u);
  assert.match(checked, /"schemaVersion":1/u);
  assert.match(checked, /Shall I check delivery\?$/u);
  const url = "https://shop.example/laptop-a/";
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

test("general collections keep expandable details in cards and readable fallbacks", () => {
  const content = block({
    kind: "collection",
    title: "Sweet snacks",
    items: [
      {
        title: "Apple slices with yoghurt",
        subtitle: "Fresh, crunchy and easy to prepare",
        details: [
          "Ingredients: apple and plain yoghurt",
          "Method: slice and serve",
        ],
        imageQuery: "apple slices yoghurt",
      },
    ],
  });
  const cards = parseAnswerCardsV1(
    content.match(/```teyrin-cards\n([\s\S]*?)```/u)?.[1] ?? "",
  );
  assert.equal(cards?.kind, "collection");
  assert.equal(cards?.items[0]?.details?.length, 2);
  assert.equal(cards?.items[0]?.imageQuery, "apple slices yoghurt");
  const readable = answerCardsAsTextV1(content);
  assert.match(readable, /Ingredients: apple and plain yoghurt/u);
  assert.match(readable, /Method: slice and serve/u);
  assert.doesNotMatch(readable, /```|imageQuery/u);
});

test("a model cannot supply its own card photo or retain a photo query", () => {
  const checked = checkAnswerCardsV1(
    block({
      kind: "collection",
      items: [
        {
          title: "Fruit",
          imageQuery: "private family names",
          image: {
            alt: "Injected",
            url: "https://upload.wikimedia.org/injected.png",
          },
        },
      ],
    }),
    [],
  );
  assert.doesNotMatch(checked, /imageQuery|injected|private family/u);
  assert.match(checked, /Fruit/u);
});

test("Teyrin resolves safe general photo subjects once and fails readably", async () => {
  const queries: string[] = [];
  const content = [
    "Here are some ideas.",
    "",
    "```teyrin-cards",
    JSON.stringify({
      kind: "collection",
      title: "Snacks",
      items: [
        { title: "Apple slices", imageQuery: "apple slices" },
        { title: "Apple slices again", imageQuery: "apple slices" },
        { title: "Private detail", imageQuery: "private family names" },
        {
          title: "Injected photo",
          image: { alt: "Bad", url: "https://upload.wikimedia.org/bad.png" },
        },
      ],
    }),
    "```",
  ].join("\n");
  const checked = await checkAnswerCardsWithPhotosV1(content, [], {
    isSafePhotoQuery: (query) => !query.includes("private"),
    lookupPhoto: async (query) => {
      queries.push(query);
      if (query === "Injected photo") return undefined;
      return [
        {
          alt: query,
          attribution: "Wikipedia · Wikimedia Commons",
          sourceTitle: query,
          sourceUrl: "https://en.wikipedia.org/wiki/Fruit",
          url: "https://upload.wikimedia.org/fruit.png",
        },
        {
          alt: "Wrong host",
          url: "https://attacker.example/tracking.png",
        },
      ];
    },
  });
  assert.deepEqual(queries.sort(), ["apple slices"]);
  const cards = parseAnswerCardsV1(
    checked.match(/```teyrin-cards\n([\s\S]*?)```/u)?.[1] ?? "",
  );
  assert.equal(
    cards?.items[0]?.image?.url,
    "https://upload.wikimedia.org/fruit.png",
  );
  assert.equal(cards?.items[0]?.image?.query, "apple slices");
  assert.equal(cards?.items[1]?.image, undefined);
  assert.equal(cards?.items[2]?.image, undefined);
  assert.equal(cards?.items[3]?.image, undefined);
  assert.doesNotMatch(checked, /imageQuery|attacker|bad\.png/u);
  assert.match(answerCardsAsTextV1(checked), /Private detail/u);
});

test("serving calculators use exact local arithmetic and readable base quantities", () => {
  const content = block({
    kind: "collection",
    title: "Pancakes",
    calculator: {
      base: 4,
      label: "Servings",
      min: 1,
      max: 12,
      step: 1,
      value: 4,
    },
    items: [
      { title: "Flour", amount: 200, unit: "g" },
      { title: "Milk", amount: 0.3, unit: "l" },
      { title: "Invalid", amount: Number.POSITIVE_INFINITY },
    ],
  });
  const cards = parseAnswerCardsV1(
    content.match(/```teyrin-cards\n([\s\S]*?)```/u)?.[1] ?? "",
  )!;
  const calculator = cards.calculator!;
  assert.equal(scaleAnswerCardAmountV1(200, calculator, 6), 300);
  assert.equal(scaleAnswerCardAmountV1(0.3, calculator, 6), 0.45);
  assert.equal(scaleAnswerCardAmountV1(200, calculator, 999), 600);
  assert.equal(formatAnswerCardAmountV1(0.45), "0.45");
  assert.equal(cards.items[2]?.amount, undefined);
  const readable = answerCardsAsTextV1(content);
  assert.match(readable, /Flour\*\* – 200 g/u);
  assert.match(readable, /Milk\*\* – 0.3 l/u);
  assert.doesNotMatch(readable, /calculator|base|servings/iu);
});

test("a map can contain one confirmed place but never an invalid one", () => {
  const one = validateMapCardPayload({
    places: [{ name: "York Minster", lat: 53.962, lon: -1.0819 }],
  });
  assert.equal(one?.places.length, 1);
  assert.equal(validateMapCardPayload({ places: [] }), null);
  assert.equal(
    validateMapCardPayload({ places: [{ name: "Nowhere", lat: 120, lon: 0 }] }),
    null,
  );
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

test("query changes preserve the product id and never add model text", () => {
  const link = (url: string, used: string[]) =>
    /"url":"([^"]+)"/u.exec(
      checkAnswerCardsV1(block({ items: [{ title: "Kettle", url }] }), used),
    )?.[1];
  // Dropped by the answer: restore the product id from the page actually read.
  assert.equal(
    link("https://shop.example/kettle", ["https://shop.example/kettle?pid=7"]),
    "https://shop.example/kettle?pid=7",
  );
  assert.equal(
    link("https://www.shop.example/kettle?pid=7&utm_source=model", [
      "https://shop.example/kettle?pid=7",
    ]),
    "https://shop.example/kettle?pid=7",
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

test("shared photo contract allows any generic public subject and blocks personal/private queries", async () => {
  const fixturePath = join(
    process.cwd(),
    "..",
    "..",
    "packages",
    "contracts",
    "fixtures",
    "answer-card-photos.json",
  );
  const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as {
    readonly personalMemoriesSample: readonly string[];
    readonly projectNamesSample: readonly string[];
    readonly safeQueries: readonly string[];
    readonly unsafeQueries: readonly string[];
  };
  const blocked = extractPersonalBlockedTokensV1(
    fixture.personalMemoriesSample,
    fixture.projectNamesSample,
  );
  assert.equal(blocked.has("maeve"), true);
  assert.equal(blocked.has("etta"), true);
  assert.equal(blocked.has("jo"), true);

  for (const safe of fixture.safeQueries) {
    assert.equal(
      isSafeGeneralCardPhotoQueryV1(safe, blocked),
      true,
      `expected safe query to be allowed: ${safe}`,
    );
  }
  for (const unsafe of fixture.unsafeQueries) {
    assert.equal(
      isSafeGeneralCardPhotoQueryV1(unsafe, blocked),
      false,
      `expected unsafe query to be blocked: ${unsafe}`,
    );
  }

  const requested: string[] = [];
  const reply = block({
    items: [
      {
        imageQuery: "banana oat muffins",
        subtitle: "Mashed banana, oats and eggs",
        title: "Banana and oat muffins",
      },
      {
        imageQuery: "Maeve's yoghurt bites",
        subtitle: "Should never trigger lookup",
        title: "Maeve's yoghurt bites",
      },
      {
        imageQuery: "etta pasta",
        subtitle: "Blocked via saved personal memory name",
        title: "Etta's pasta",
      },
      {
        imageQuery: "sweet potato wedges",
        subtitle: "Air-fried with olive oil",
        title: "Sweet potato wedges",
      },
    ],
    kind: "collection",
    title: "Snacks",
  });
  const checked = await checkAnswerCardsWithPhotosV1(reply, [], {
    blockedPersonalTokens: blocked,
    isSafePhotoQuery: () => true,
    lookupPhoto: async (query) => {
      requested.push(query);
      return [
        {
          alt: query,
          attribution: "Wikimedia Commons",
          url: `https://upload.wikimedia.org/${encodeURIComponent(query)}.jpg`,
        },
      ];
    },
  });
  assert.deepEqual(requested, ["banana oat muffins", "sweet potato wedges"]);
  const parsed = parseAnswerCardsV1(
    /```teyrin-cards\n([\s\S]*?)```/u.exec(checked)?.[1] ?? "",
  );
  assert.equal(parsed?.items[0]?.image?.query, "banana oat muffins");
  assert.equal(parsed?.items[1]?.image, undefined);
  assert.equal(parsed?.items[2]?.image, undefined);
  assert.equal(parsed?.items[3]?.image?.query, "sweet potato wedges");
});

test("extractPersonalBlockedTokensV1 blocks sentence-start names and multi-word project phrases inside longer queries", async () => {
  const blocked = extractPersonalBlockedTokensV1(
    ["Rosalind likes gardening."],
    ["Juniper Vale"],
  );
  const attempted: string[] = [];
  const reply = block({
    items: [
      { imageQuery: "juniper vale garden", title: "Juniper Vale garden" },
      { imageQuery: "rosalind garden", title: "Rosalind garden" },
      { imageQuery: "Juniper Vale", title: "Juniper Vale" },
      { imageQuery: "banana bread", title: "Banana bread" },
    ],
    kind: "collection",
    title: "Ideas",
  });
  await checkAnswerCardsWithPhotosV1(reply, [], {
    blockedPersonalTokens: blocked,
    isSafePhotoQuery: () => true,
    lookupPhoto: async (q) => {
      attempted.push(q);
      return undefined;
    },
  });
  assert.deepEqual(attempted, ["banana bread"]);
});
