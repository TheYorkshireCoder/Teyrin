import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import {
  FREE_PLAN_MODELS,
  isFreePassActive,
  isFreePlanModel,
  isPaidPlanId,
  licenceState,
  modelsForPlan,
  PAID_PLAN_MODELS,
  PLAN_MODELS,
  PLANS,
  signFreePass,
  signLicence,
  verifyFreePass,
  verifyLicence,
  type FreePassV1,
  type LicenceV1,
} from "./index.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
const licence: LicenceV1 = {
  deviceId: "5d0c1f0e-6f5a-4a51-9b0e-3a3c1b0f7a11",
  expiresAt: 3_000,
  issuedAt: 1_000,
  paidThrough: 2_000,
  plan: "business",
  seats: 4,
  subscriptionId: "sub_01abc",
  v: 1,
};

test("a signed licence comes back unchanged", () => {
  assert.deepEqual(
    verifyLicence(signLicence(licence, privateKey), pem),
    licence,
  );
});

test("a changed, foreign or malformed licence is refused", () => {
  const token = signLicence(licence, privateKey);
  const [prefix, , signature] = token.split(".");
  const altered = Buffer.from(
    JSON.stringify({ ...licence, seats: 400 }),
  ).toString("base64url");
  assert.equal(
    verifyLicence(`${prefix}.${altered}.${signature}`, pem),
    undefined,
  );
  const other = generateKeyPairSync("ed25519");
  assert.equal(
    verifyLicence(signLicence(licence, other.privateKey), pem),
    undefined,
  );
  for (const bad of ["", "a.b.c", token.slice(1), "x".repeat(5_000), 7, null]) {
    assert.equal(verifyLicence(bad, pem), undefined);
  }
  assert.equal(verifyLicence(token, "not a key"), undefined);
});

test("a licence outside the plan's limits cannot be signed", () => {
  for (const wrong of [
    { seats: 0 },
    { seats: 501 },
    { plan: "professional" as const, seats: 2 },
    { deviceId: "laptop" },
    { expiresAt: 1_000 },
  ]) {
    assert.throws(() => signLicence({ ...licence, ...wrong }, privateKey));
  }
});

test("a licence is active, then in grace, then ended", () => {
  assert.equal(licenceState(licence, 1_999), "active");
  assert.equal(licenceState(licence, 2_000), "grace");
  assert.equal(licenceState(licence, 3_000), "ended");
});

test("pro plan and model rosters match paid and free boundaries", () => {
  assert.equal(isPaidPlanId("cloud_sync"), true);
  assert.equal(isPaidPlanId("pro"), true);
  assert.equal(isPaidPlanId("professional"), true);
  assert.equal(isPaidPlanId("business"), true);
  assert.equal(isPaidPlanId("personal"), false);
  assert.equal(PLANS.cloud_sync.name, "Cloud Sync");
  assert.equal(PLANS.cloud_sync.computersPerSeat, 3);
  assert.equal(PLANS.cloud_sync.maxSeats, 1);
  assert.equal(PLANS.pro.name, "Pro");
  assert.equal(PLANS.pro.computersPerSeat, 5);
  assert.equal(PLANS.pro.maxSeats, 1);

  const syncLicence: LicenceV1 = { ...licence, plan: "cloud_sync", seats: 1 };
  assert.deepEqual(
    verifyLicence(signLicence(syncLicence, privateKey), pem),
    syncLicence,
  );
  assert.throws(() => signLicence({ ...syncLicence, seats: 2 }, privateKey));

  const proLicence: LicenceV1 = { ...licence, plan: "pro", seats: 1 };
  assert.deepEqual(
    verifyLicence(signLicence(proLicence, privateKey), pem),
    proLicence,
  );
  assert.throws(() => signLicence({ ...proLicence, seats: 2 }, privateKey));

  assert.deepEqual(modelsForPlan("personal"), FREE_PLAN_MODELS);
  assert.deepEqual(modelsForPlan("cloud_sync"), FREE_PLAN_MODELS);
  assert.deepEqual(modelsForPlan("professional"), PLAN_MODELS);
  assert.deepEqual(modelsForPlan("pro"), PLAN_MODELS);
  assert.deepEqual(modelsForPlan("business"), PLAN_MODELS);
  assert.deepEqual(PLAN_MODELS, [...PAID_PLAN_MODELS, ...FREE_PLAN_MODELS]);
  assert.equal(isFreePlanModel("nemotron-3.5-lightning-free"), true);
  assert.equal(isFreePlanModel("deepseek-v4.1-flash"), false);
});

test("free passes stay strictly separate from paid licences", () => {
  const pass: FreePassV1 = {
    deviceId: "5d0c1f0e-6f5a-4a51-9b0e-3a3c1b0f7a11",
    expiresAt: 5_000,
    issuedAt: 1_000,
    v: 1,
  };
  const signedPass = signFreePass(pass, privateKey);
  const signedLicence = signLicence(licence, privateKey);
  assert.match(signedPass, /^teyrinf1\./u);
  assert.deepEqual(verifyFreePass(signedPass, pem), pass);
  assert.equal(isFreePassActive(pass, 4_999), true);
  assert.equal(isFreePassActive(pass, 5_000), false);
  assert.equal(verifyLicence(signedPass, pem), undefined);
  assert.equal(verifyFreePass(signedLicence, pem), undefined);
  assert.throws(() => signFreePass({ ...pass, expiresAt: 1_000 }, privateKey));
  assert.throws(() =>
    signFreePass({ ...pass, deviceId: "not-a-uuid" }, privateKey),
  );
  const stranger = generateKeyPairSync("ed25519");
  assert.equal(
    verifyFreePass(signFreePass(pass, stranger.privateKey), pem),
    undefined,
  );
});
