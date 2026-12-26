import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import {
  AppStoreConnectClient,
  GooglePlayClient,
  createAppStoreConnectJwt,
  createGooglePlayAccessToken,
  appleAltoolUploadCommand,
  easSubmitCommand,
  fastlaneCommand,
} from "./release-adapters.js";

const NOW = () => new Date("2026-12-06T12:00:00.000Z");

test("a Google service-account assertion is exchanged for a token", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let requestUrl = "";
  let requestBody = "";
  const fetchImplementation = (async (url: string | URL, init?: RequestInit) => {
    requestUrl = String(url);
    requestBody = String(init?.body ?? "");
    return new Response(JSON.stringify({ access_token: "ya29.token_abcdefghijklmnop", expires_in: 3600 }), {
      status: 200,
    });
  }) as typeof fetch;
  const result = await createGooglePlayAccessToken({
    fetchImplementation,
    now: NOW,
    serviceAccount: {
      clientEmail: "publisher@teyrin.iam.gserviceaccount.com",
      privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    },
  });
  assert.equal(result.accessToken, "ya29.token_abcdefghijklmnop");
  assert.equal(requestUrl, "https://oauth2.googleapis.com/token");
  assert.match(requestBody, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/u);
  const assertion = new URLSearchParams(requestBody).get("assertion") ?? "";
  const [header, claims] = assertion.split(".");
  assert.equal(
    JSON.parse(Buffer.from(header!, "base64url").toString("utf8")).alg,
    "RS256",
  );
  assert.equal(
    JSON.parse(Buffer.from(claims!, "base64url").toString("utf8")).scope,
    "https://www.googleapis.com/auth/androidpublisher",
  );
});

test("Google Play edits, bundle upload, track assignment and commit use official paths", async () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  const fetchImplementation = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ body: init?.body as string | undefined, method: String(init?.method), url: String(url) });
    const path = String(url);
    if (path.endsWith("/edits") && init?.method === "POST") {
      return new Response(JSON.stringify({ id: "edit_123" }), { status: 200 });
    }
    if (path.includes("uploadType=media")) {
      return new Response(JSON.stringify({ versionCode: 431 }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const client = new GooglePlayClient({
    accessToken: async () => "ya29.token_abcdefghijklmnop",
    fetchImplementation,
    now: NOW,
  });
  const edit = await client.createEdit("com.fieldradar.app");
  assert.deepEqual(edit, { editId: "edit_123", packageName: "com.fieldradar.app" });
  const upload = await client.uploadBundle(edit, new Uint8Array([1, 2, 3]));
  assert.equal(upload.versionCode, 431);
  await client.assignTrack({
    edit,
    releaseName: "2.4.0",
    status: "inProgress",
    track: "internal",
    userFraction: 0.1,
    versionCode: 431,
  });
  await client.commitEdit(edit);
  const trackCall = calls.find(
    (call) => call.url.includes("/tracks/internal") && call.method === "PUT",
  );
  assert.ok(trackCall);
  assert.equal(trackCall?.method, "PUT");
  assert.match(trackCall?.body ?? "", /"status":"inProgress"/u);
  assert.match(trackCall?.body ?? "", /0\.1/u);
  assert.equal(
    calls.some((call) => call.url.includes("/edits/edit_123:commit")),
    true,
  );
  assert.ok(calls.every((call) => call.url.startsWith("https://androidpublisher.googleapis.com/")));
});

test("a staged rollout without a fraction is refused before any request", async () => {
  const client = new GooglePlayClient({
    accessToken: async () => "ya29.token_abcdefghijklmnop",
    fetchImplementation: (async () => new Response("{}")) as typeof fetch,
  });
  await assert.rejects(
    client.assignTrack({
      edit: { editId: "e", packageName: "com.a.b" },
      status: "inProgress",
      track: "production",
      versionCode: 1,
    }),
    /user fraction/iu,
  );
});

test("an invalid Android package name never reaches the network", async () => {
  let called = false;
  const client = new GooglePlayClient({
    accessToken: async () => "ya29.token_abcdefghijklmnop",
    fetchImplementation: (async () => {
      called = true;
      return new Response("{}");
    }) as typeof fetch,
  });
  await assert.rejects(client.createEdit("not a package"), /application id/iu);
  assert.equal(called, false);
});

test("App Store Connect JWT is an ES256 assertion with the right audience", () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwt = createAppStoreConnectJwt({
    issuerId: "57246542-96fe-1a63-e053-0824d011072a",
    keyId: "2X9R4HXF34",
    now: NOW,
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  });
  const [header, claims, signature] = jwt.split(".");
  const parsedHeader = JSON.parse(Buffer.from(header!, "base64url").toString("utf8"));
  const parsedClaims = JSON.parse(Buffer.from(claims!, "base64url").toString("utf8"));
  assert.equal(parsedHeader.alg, "ES256");
  assert.equal(parsedHeader.kid, "2X9R4HXF34");
  assert.equal(parsedClaims.aud, "appstoreconnect-v1");
  assert.equal(parsedClaims.iss, "57246542-96fe-1a63-e053-0824d011072a");
  assert.ok((signature ?? "").length > 40);
});

test("App Store Connect reads builds and versions without inventing state", async () => {
  const requested: string[] = [];
  const fetchImplementation = (async (url: string | URL) => {
    requested.push(String(url));
    if (String(url).includes("/v1/builds?filter")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              attributes: { processingState: "VALID", uploadedDate: "2026-12-06T10:00:00Z", version: "42" },
              id: "build_1",
            },
          ],
        }),
      );
    }
    if (String(url).includes("/appStoreVersions")) {
      return new Response(
        JSON.stringify({
          data: [
            { attributes: { appStoreState: "WAITING_FOR_REVIEW", versionString: "2.4.0" }, id: "v1" },
          ],
        }),
      );
    }
    return new Response(JSON.stringify({ data: { attributes: { processingState: "PROCESSING" }, id: "build_1" } }));
  }) as typeof fetch;
  const client = new AppStoreConnectClient({
    fetchImplementation,
    token: async () => "asc.jwt",
  });
  const builds = await client.listBuilds("123456");
  assert.deepEqual(builds, [
    {
      id: "build_1",
      processingState: "VALID",
      uploadedDate: "2026-12-06T10:00:00Z",
      version: "42",
    },
  ]);
  const versions = await client.listVersions("123456");
  assert.equal(versions[0]?.state, "WAITING_FOR_REVIEW");
  const build = await client.getBuild("build_1");
  assert.equal(build.processingState, "PROCESSING");
  assert.ok(requested.every((url) => url.startsWith("https://api.appstoreconnect.apple.com/")));
});

test("EAS and Fastlane command builders quote values and never embed a secret", () => {
  const eas = easSubmitCommand({ path: "/tmp/my build.aab", platform: "android", track: "internal" });
  assert.match(eas.command, /^eas submit --platform android/u);
  assert.match(eas.command, /'\/tmp\/my build\.aab'/u);
  assert.deepEqual(eas.credentialReferences, ["eas"]);
  const fastlane = fastlaneCommand({ lane: "beta", platform: "ios" });
  assert.equal(fastlane.command, "bundle exec fastlane ios beta");
  assert.throws(() => fastlaneCommand({ lane: "beta; rm -rf /", platform: "ios" }), /lane name/iu);
});

test("Google Play track assignment preserves unrelated releases", async () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  const fetchImplementation = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    calls.push({ body: init?.body as string | undefined, method: String(init?.method), url: target });
    if (target.endsWith("/edits") && init?.method === "POST") {
      return new Response(JSON.stringify({ id: "edit_1" }), { status: 200 });
    }
    if (target.includes("/tracks/internal") && init?.method === "GET") {
      return new Response(
        JSON.stringify({
          releases: [
            { status: "completed", versionCodes: ["100"] },
            { status: "inProgress", userFraction: 0.2, versionCodes: ["200"] },
          ],
          track: "internal",
        }),
      );
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const client = new GooglePlayClient({
    accessToken: async () => "ya29.token_abcdefghijklmnop",
    fetchImplementation,
  });
  await client.assignTrack({
    edit: { editId: "edit_1", packageName: "com.fieldradar.app" },
    releaseName: "2.4.0",
    status: "completed",
    track: "internal",
    versionCode: 200,
  });
  const put = calls.find(
    (call) => call.url.includes("/tracks/internal") && call.method === "PUT",
  );
  assert.ok(put);
  const body = JSON.parse(put!.body ?? "{}") as {
    releases: { status: string; versionCodes: string[] }[];
  };
  assert.deepEqual(
    body.releases.map((release) => release.versionCodes),
    [["100"], ["200"]],
  );
  assert.equal(body.releases[0]?.status, "completed");
  assert.equal(body.releases[1]?.status, "completed");
});

test("App Store submission only accepts the exact approved version", async () => {
  const posted: string[] = [];
  const fetchImplementation = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target.includes("/appStoreVersions")) {
      return new Response(
        JSON.stringify({
          data: [
            { attributes: { appStoreState: "PREPARE_FOR_SUBMISSION", versionString: "2.4.0" }, id: "version_240" },
            { attributes: { appStoreState: "PREPARE_FOR_SUBMISSION", versionString: "2.5.0" }, id: "version_250" },
          ],
        }),
      );
    }
    posted.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ data: { id: "submission_1" } }), { status: 200 });
  }) as typeof fetch;
  const client = new AppStoreConnectClient({
    fetchImplementation,
    token: async () => "asc.jwt",
  });
  await assert.rejects(
    client.submitVersionForReview("1234567890", "version_250", "2.4.0"),
    /does not have the approved version/iu,
  );
  const submitted = await client.submitVersionForReview(
    "1234567890",
    "version_240",
    "2.4.0",
  );
  assert.equal(submitted.submissionId, "submission_1");
  assert.match(posted[0] ?? "", /version_240/);
  assert.doesNotMatch(posted[0] ?? "", /version_250/);
});

test("App Store exact finders never return a different build or version", async () => {
  const fetchImplementation = (async (url: string | URL) => {
    const target = String(url);
    if (target.includes("/v1/builds")) {
      return new Response(
        JSON.stringify({
          data: [
            { attributes: { processingState: "VALID", version: "41" }, id: "build_41" },
            { attributes: { processingState: "PROCESSING", version: "42" }, id: "build_42" },
          ],
        }),
      );
    }
    return new Response(
      JSON.stringify({
        data: [
          { attributes: { appStoreState: "READY_FOR_SALE", versionString: "2.3.0" }, id: "v230" },
          { attributes: { appStoreState: "PREPARE_FOR_SUBMISSION", versionString: "2.4.0" }, id: "v240" },
        ],
      }),
    );
  }) as typeof fetch;
  const client = new AppStoreConnectClient({
    fetchImplementation,
    token: async () => "asc.jwt",
  });
  assert.equal((await client.findBuildByNumber("123", "42"))?.id, "build_42");
  assert.equal((await client.findBuildByNumber("123", "99")), undefined);
  assert.equal(
    (await client.findVersionByMarketingVersion("123", "2.4.0"))?.id,
    "v240",
  );
  assert.equal(
    (await client.findVersionByMarketingVersion("123", "9.9.9")),
    undefined,
  );
});


test("altool command targets the approved IPA with API-key auth only", () => {
  const command = appleAltoolUploadCommand({
    apiIssuer: "issuer-id",
    apiKeyId: "KEYID12345",
    path: "/tmp/FieldRadar.ipa",
  });
  assert.match(command.command, /^xcrun altool --upload-app --type ios/u);
  assert.match(command.command, /--apiKey KEYID12345/u);
  assert.match(command.command, /--apiIssuer issuer-id/u);
  assert.equal(command.command.includes("PRIVATE KEY"), false);
  assert.deepEqual(command.credentialReferences, ["app_store_connect"]);
});

test("Google Play listings are read and updated inside an edit", async () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  const fetchImplementation = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    calls.push({ body: init?.body as string | undefined, method: String(init?.method), url: target });
    if (target.endsWith("/edits") && init?.method === "POST") {
      return new Response(JSON.stringify({ id: "edit_meta" }), { status: 200 });
    }
    if (target.endsWith("/listings") && init?.method === "GET") {
      return new Response(
        JSON.stringify({
          listings: [
            {
              fullDescription: "Field mapping for survey teams.",
              language: "en-US",
              shortDescription: "Field maps",
              title: "FieldRadar",
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const client = new GooglePlayClient({
    accessToken: async () => "ya29.token_abcdefghijklmnop",
    fetchImplementation,
  });
  const listings = await client.listListings("com.fieldradar.app");
  assert.equal(listings[0]?.title, "FieldRadar");
  await client.updateListing({
    edit: { editId: "edit_meta", packageName: "com.fieldradar.app" },
    language: "en-US",
    title: "FieldRadar 2",
  });
  const put = calls.find((call) => call.method === "PUT");
  assert.ok(put);
  assert.match(put!.body ?? "", /FieldRadar 2/u);
});

test("App Store localisations are read and proposed through official endpoints", async () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  const fetchImplementation = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    calls.push({ body: init?.body as string | undefined, method: String(init?.method ?? "GET"), url: target });
    if (init?.method === "PATCH") return new Response("{}", { status: 200 });
    return new Response(
      JSON.stringify({
        data: [
          {
            attributes: {
              description: "Map the field.",
              keywords: "survey,maps",
              locale: "en-US",
              releaseNotes: "Offline fixes",
              supportUrl: "https://example.com/support",
            },
            id: "loc_1",
          },
        ],
      }),
    );
  }) as typeof fetch;
  const client = new AppStoreConnectClient({
    fetchImplementation,
    token: async () => "asc.jwt",
  });
  const localizations = await client.listLocalizations("version_1");
  assert.equal(localizations[0]?.locale, "en-US");
  await client.updateLocalization("loc_1", {
    releaseNotes: "Offline fixes and faster sync",
  });
  const patch = calls.find((call) => call.method === "PATCH");
  assert.ok(patch);
  assert.match(patch!.body ?? "", /Offline fixes and faster sync/u);
});
