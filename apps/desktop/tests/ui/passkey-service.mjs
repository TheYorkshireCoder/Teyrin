/* global Buffer, Request, URL, console, process */
// The real plan service with a made-up plan, for sign-in-page.spec.ts.
// Prints its address and the plan's licence, then waits to be stopped.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

const root = new URL("../../../../", import.meta.url);
const { createBillingHandler } = await import(
  new URL("services/billing/dist/index.js", root)
);
const { signLicence } = await import(
  new URL("packages/licensing/dist/index.js", root)
);
const site = process.argv[2];
const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("services/billing/schema.sql", root), "utf8"));
const statement = (sql, values) => ({
  all: async () => ({ results: db.prepare(sql).all(...values) }),
  bind: (...next) => statement(sql, next),
  first: async () => db.prepare(sql).get(...values) ?? null,
  run: async () => ({
    meta: { changes: db.prepare(sql).run(...values).changes },
  }),
});
const { privateKey } = generateKeyPairSync("ed25519");
const paidThrough = Date.now() + 28 * 24 * 60 * 60 * 1_000;
const deviceId = randomUUID();
db.prepare(
  `INSERT INTO subscriptions (id, customer_id, plan, seats, status, paid_through, event_at)
   VALUES ('sub_1', 'cus_1', 'professional', 1, 'active', ?, '')`,
).run(paidThrough);
db.prepare("INSERT INTO devices VALUES ('sub_1', ?, 0, 'computer')").run(
  deviceId,
);
const handle = createBillingHandler({
  database: {
    batch: async (all) => Promise.all(all.map((one) => one.run())),
    prepare: (sql) => statement(sql, []),
  },
  licencePrivateKey: privateKey,
  passkeySite: { origin: site, rpId: "localhost" },
  pricePlans: { price_pro: "professional" },
  stripeSecretKey: "sk_not_used",
  stripeWebhookSecret: "not-used",
  testMode: false,
});
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const answer = await handle(
    new Request(`http://localhost${request.url}`, {
      headers: request.headers,
      method: request.method,
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
    }),
  );
  response.writeHead(answer.status, Object.fromEntries(answer.headers));
  response.end(Buffer.from(await answer.arrayBuffer()));
});
server.listen(0, "localhost", () => {
  const licence = signLicence(
    {
      deviceId,
      expiresAt: paidThrough,
      issuedAt: Date.now(),
      paidThrough,
      plan: "professional",
      seats: 1,
      subscriptionId: "sub_1",
      v: 1,
    },
    privateKey,
  );
  console.log(JSON.stringify({ licence, port: server.address().port }));
});
