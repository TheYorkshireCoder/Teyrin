import assert from "node:assert/strict";
import test from "node:test";

import {
  clampCloudBriefingRunsLimit,
  deleteCloudBriefing,
  listCloudBriefingRuns,
  listCloudBriefings,
  runCloudBriefingNow,
  saveCloudBriefing,
  validateCloudBriefingSaveInput,
  type CloudBriefingRecordV1,
  type CloudBriefingRunRecordV1,
} from "../src/main/cloud-briefings-client.js";
import { deriveCloudOwnerId } from "../src/main/cloud-connector-promotion.js";

const SYNTHETIC_LICENCE = ["teyrin", "test", "licence", "briefings", "v1"].join(
  "-",
);
const SYNC_URL = "https://sync.teyrin.app";
const TEST_OWNER_ID = deriveCloudOwnerId("briefings-owner-seed-1");

test("Cloud Briefings client sends X-Teyrin-Owner-Id, X-Teyrin-Platform, DST-safe localHour/localMinute/timezone, and handles partial run status across all 5 endpoints", async () => {
  const requests: {
    readonly auth: string | null;
    readonly body: Record<string, unknown> | undefined;
    readonly method: string;
    readonly ownerId: string | null;
    readonly pathWithQuery: string;
    readonly platform: string | null;
  }[] = [];

  const storedBriefings = new Map<string, CloudBriefingRecordV1>();
  const storedRuns: CloudBriefingRunRecordV1[] = [];

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    requests.push({
      auth: headers.get("Authorization"),
      body,
      method: init?.method ?? "GET",
      ownerId: headers.get("X-Teyrin-Owner-Id"),
      pathWithQuery: `${url.pathname}${url.search}`,
      platform: headers.get("X-Teyrin-Platform"),
    });

    if (init?.method === "GET" && url.pathname === "/v1/cloud-briefings") {
      return Response.json({ briefings: [...storedBriefings.values()] });
    }

    const putMatch = /^\/v1\/cloud-briefings\/([^/]+)$/u.exec(url.pathname);
    if (init?.method === "PUT" && putMatch?.[1] && body) {
      const id = decodeURIComponent(putMatch[1]);
      const record: CloudBriefingRecordV1 = {
        createdAt: "2026-12-29T08:00:00.000Z",
        ...(typeof body["dayOfWeek"] === "number"
          ? { dayOfWeek: body["dayOfWeek"] }
          : {}),
        enabled: body["enabled"] !== false,
        hourUtc: Number(body["hourUtc"]),
        id,
        includeConnectorIds: Array.isArray(body["includeConnectorIds"])
          ? (body["includeConnectorIds"] as string[])
          : [],
        includeWeather: body["includeWeather"] === true,
        ...(typeof body["localHour"] === "number"
          ? { localHour: body["localHour"] }
          : {}),
        ...(typeof body["localMinute"] === "number"
          ? { localMinute: body["localMinute"] }
          : {}),
        minuteUtc: Number(body["minuteUtc"]),
        nextRunAt: "2026-12-30T08:00:00.000Z",
        ...(typeof body["promptTemplate"] === "string"
          ? { promptTemplate: body["promptTemplate"] }
          : {}),
        scheduleKind: body["scheduleKind"] as "daily" | "weekdays" | "weekly",
        ...(typeof body["timezone"] === "string"
          ? { timezone: body["timezone"] }
          : {}),
        title: String(body["title"]),
        updatedAt: "2026-12-29T08:00:00.000Z",
        ...(typeof body["weatherLocation"] === "string"
          ? { weatherLocation: body["weatherLocation"] }
          : {}),
      };
      storedBriefings.set(id, record);
      return Response.json({ briefing: record, ok: true });
    }

    const runNowMatch = /^\/v1\/cloud-briefings\/([^/]+)\/run-now$/u.exec(
      url.pathname,
    );
    if (init?.method === "POST" && runNowMatch?.[1]) {
      const id = decodeURIComponent(runNowMatch[1]);
      const briefing = storedBriefings.get(id);
      if (!briefing) {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      const run: CloudBriefingRunRecordV1 = {
        briefingId: id,
        contentMarkdown:
          "## Morning Briefing\n- Clear skies in London\n- GitHub could not be reached",
        createdAt: "2026-12-29T08:05:00.000Z",
        expiresAt: "2027-01-28T08:05:00.000Z",
        runId: "run_brief_1",
        status: "partial",
        title: briefing.title,
      };
      storedRuns.unshift(run);
      return Response.json({
        ok: true,
        push: { failed: 0, sent: 1, skippedQuietHours: 0 },
        run,
      });
    }

    if (init?.method === "GET" && url.pathname === "/v1/cloud-briefings/runs") {
      return Response.json({ runs: storedRuns });
    }

    if (init?.method === "DELETE" && putMatch?.[1]) {
      const id = decodeURIComponent(putMatch[1]);
      storedBriefings.delete(id);
      return Response.json({ deleted: true, ok: true });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  };

  const auth = {
    deviceName: "Office Mac",
    fetcher,
    licenceToken: SYNTHETIC_LICENCE,
    ownerId: TEST_OWNER_ID,
    platform: "macos" as const,
    serviceUrl: SYNC_URL,
  };

  // 1. PUT /v1/cloud-briefings/:id with DST-safe localHour/localMinute/timezone
  const saved = await saveCloudBriefing(auth, {
    enabled: true,
    id: "morning_brief",
    includeConnectorIds: ["microsoft_365", "github"],
    includeWeather: true,
    localHour: 7,
    localMinute: 30,
    promptTemplate: "Focus on urgent client emails.",
    scheduleKind: "weekdays",
    timezone: "Europe/London",
    title: "Morning briefing",
    weatherLocation: "London, UK",
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.briefing.id, "morning_brief");
  assert.equal(saved.briefing.localHour, 7);
  assert.equal(saved.briefing.localMinute, 30);
  assert.equal(saved.briefing.timezone, "Europe/London");
  assert.equal(requests[0]?.method, "PUT");
  assert.equal(requests[0]?.pathWithQuery, "/v1/cloud-briefings/morning_brief");
  assert.equal(requests[0]?.auth, `Bearer ${SYNTHETIC_LICENCE}`);
  assert.equal(requests[0]?.body?.["localHour"], 7);
  assert.equal(requests[0]?.body?.["localMinute"], 30);
  assert.equal(requests[0]?.body?.["timezone"], "Europe/London");
  assert.deepEqual(requests[0]?.body?.["includeConnectorIds"], [
    "microsoft_365",
    "github",
  ]);

  // 2. GET /v1/cloud-briefings
  const listed = await listCloudBriefings(auth);
  assert.equal(listed.briefings.length, 1);
  assert.equal(listed.briefings[0]?.title, "Morning briefing");
  assert.equal(requests[1]?.method, "GET");
  assert.equal(requests[1]?.pathWithQuery, "/v1/cloud-briefings");

  // 3. POST /v1/cloud-briefings/:id/run-now -> partial status preserved
  const runNow = await runCloudBriefingNow(auth, "morning_brief");
  assert.equal(runNow.ok, true);
  assert.equal(runNow.run.runId, "run_brief_1");
  assert.equal(runNow.run.status, "partial");
  assert.equal(runNow.push.sent, 1);
  assert.equal(requests[2]?.method, "POST");
  assert.equal(
    requests[2]?.pathWithQuery,
    "/v1/cloud-briefings/morning_brief/run-now",
  );

  // 4. GET /v1/cloud-briefings/runs?limit=20
  const runs = await listCloudBriefingRuns(auth, 20);
  assert.equal(runs.runs.length, 1);
  assert.equal(runs.runs[0]?.briefingId, "morning_brief");
  assert.equal(runs.runs[0]?.status, "partial");
  assert.match(runs.runs[0]?.contentMarkdown ?? "", /Clear skies/u);
  assert.equal(requests[3]?.method, "GET");
  assert.equal(requests[3]?.pathWithQuery, "/v1/cloud-briefings/runs?limit=20");

  // 5. DELETE /v1/cloud-briefings/:id
  const deleted = await deleteCloudBriefing(auth, "morning_brief");
  assert.deepEqual(deleted, { deleted: true, ok: true });
  assert.equal(requests[4]?.method, "DELETE");
  assert.equal(requests[4]?.pathWithQuery, "/v1/cloud-briefings/morning_brief");

  // Every single request must carry X-Teyrin-Owner-Id + X-Teyrin-Platform!
  for (const req of requests) {
    assert.equal(req.ownerId, TEST_OWNER_ID);
    assert.equal(req.platform, "macos");
  }
});

test("Cloud Briefings validation enforces bounds, Google CASA gate, and run limit clamping", () => {
  assert.equal(clampCloudBriefingRunsLimit(undefined), 20);
  assert.equal(clampCloudBriefingRunsLimit(0), 1);
  assert.equal(clampCloudBriefingRunsLimit(999), 50);

  // Auto-generates safe ID when omitted.
  const generated = validateCloudBriefingSaveInput({
    hourUtc: 7,
    minuteUtc: 15,
    scheduleKind: "daily",
    title: "Daily digest",
  });
  assert.match(generated.id, /^brief_[0-9a-f]{16}$/u);

  // Rejects reserved "runs" ID that collides with /v1/cloud-briefings/runs.
  assert.throws(
    () =>
      validateCloudBriefingSaveInput({
        hourUtc: 8,
        id: "runs",
        minuteUtc: 0,
        scheduleKind: "daily",
        title: "Reserved id",
      }),
    /identifier is invalid/u,
  );

  // Rejects invalid bounds.
  assert.throws(
    () =>
      validateCloudBriefingSaveInput({
        hourUtc: 24,
        minuteUtc: 0,
        scheduleKind: "daily",
        title: "Bad hour",
      }),
    /UTC hour/u,
  );
  assert.throws(
    () =>
      validateCloudBriefingSaveInput({
        hourUtc: 8,
        minuteUtc: 60,
        scheduleKind: "daily",
        title: "Bad minute",
      }),
    /UTC minute/u,
  );
  assert.throws(
    () =>
      validateCloudBriefingSaveInput({
        localHour: 24,
        localMinute: 0,
        scheduleKind: "daily",
        timezone: "Europe/London",
        title: "Bad local hour",
      }),
    /local hour/u,
  );
  assert.throws(
    () =>
      validateCloudBriefingSaveInput({
        localHour: 7,
        localMinute: 60,
        scheduleKind: "daily",
        timezone: "Europe/London",
        title: "Bad local minute",
      }),
    /local minute/u,
  );
  assert.throws(
    () =>
      validateCloudBriefingSaveInput({
        localHour: 7,
        localMinute: 0,
        scheduleKind: "daily",
        timezone: "Mars/Olympus",
        title: "Bad timezone",
      }),
    /IANA timezone/u,
  );
  assert.throws(
    () =>
      validateCloudBriefingSaveInput({
        dayOfWeek: 7,
        hourUtc: 8,
        minuteUtc: 0,
        scheduleKind: "weekly",
        title: "Bad weekday",
      }),
    /Day of week/u,
  );
  assert.throws(
    () =>
      validateCloudBriefingSaveInput({
        hourUtc: 8,
        minuteUtc: 0,
        promptTemplate: "x".repeat(1001),
        scheduleKind: "daily",
        title: "Too long prompt",
      }),
    /1000 characters/u,
  );

  // Google Workspace blocked unless CASA flag enabled.
  assert.throws(
    () =>
      validateCloudBriefingSaveInput(
        {
          hourUtc: 8,
          includeConnectorIds: ["google_workspace"],
          minuteUtc: 0,
          scheduleKind: "daily",
          title: "Gmail check",
        },
        { googleCloudConnectorsEnabled: false },
      ),
    /Google Workspace stays desktop-only/u,
  );

  // Allowed when explicitly enabled.
  const allowed = validateCloudBriefingSaveInput(
    {
      hourUtc: 8,
      includeConnectorIds: ["google_workspace"],
      minuteUtc: 0,
      scheduleKind: "daily",
      title: "Gmail check",
    },
    { googleCloudConnectorsEnabled: true },
  );
  assert.deepEqual(allowed.body.includeConnectorIds, ["google_workspace"]);
});
