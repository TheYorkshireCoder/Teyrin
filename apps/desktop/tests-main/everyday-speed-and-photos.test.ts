import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  MODEL_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
  type JsonObject,
  type ModelRequest,
  type ResearchEvidence,
  type SourceCitation,
  type WebSearchOptionsV1,
} from "@teyrin/contracts";
import { FounderStateRepository } from "@teyrin/founder-state";
import { LocalStateStore } from "@teyrin/local-state";
import {
  ResearchEvidenceCache,
  createDuckDuckGoAdapter,
} from "@teyrin/research-fabric";

import {
  FounderDesktopRuntime,
  type FounderRuntimeEncryption,
} from "../src/main/founder-runtime.js";
import {
  PLACE_GALLERY_COMPLETION_WAIT_MS,
  applyQuickEverydayFreePlanReasoningEffortV1,
  applyQuickEverydayOllamaReasoningEffortV1,
  containsPersonOrSpatialShopClauseV1,
  detectAmbiguousShopOrPersonVenueClarificationV1,
  intersectOpeningHoursWithWeatherWindowV1,
  isBareAmbiguousChainBrandV1,
  formatPrefetchedPublicWebContextMessage,
  hasPrefetchedKeyFactsV1,
  isConfirmedPublicDestinationV1,
  isPossessivePersonalNameWithoutPublicVenueV1,
  isWeatherThresholdFollowUpV1,
  planQuickEverydayPublicPrefetchV1,
  planQuickWeatherFastPathV1,
  sanitizeAssistantSourceTagsV1,
  sanitizeProviderToolResultMessages,
} from "../src/main/founder-runtime-chat.js";
import { rtWebResearchSession } from "../src/main/founder-runtime-providers.js";
import type { FounderRuntimeContext } from "../src/main/founder-runtime-types.js";
import {
  classifyModelTierForTelemetry,
  isFastTierModelV1,
  localCliFastModelFor,
} from "../src/main/local-cli-providers.js";
import {
  cleanExactPlaceNameV1,
  extractPlaceGallerySubjectV1,
  fetchPublicPlaceGalleryV1,
  type PlaceGalleryLookupDiagnosticV1,
} from "../src/main/place-images.js";
import {
  phoneReadableAnswerV1,
  sanitizeModelRequestInlineDataImages,
  stripInlineDataImagesFromText,
  stripLegacyDataImageUrls,
  validateGalleryCardPayload,
} from "../src/main/rich-answer-cards.js";
import { setStepTimingDirectory } from "../src/main/step-timing.js";
import {
  WebResearchSessionV1,
  createWebResearchToolRegistryV1,
} from "../src/main/web-research-session.js";
import { withoutExa } from "./without-exa.js";

const testSession: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-29T10:00:00.000Z",
  capabilities: ["chat.stream", "provider.configure"],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_everyday_speed",
  expiresAt: "2099-12-29T10:00:00.000Z",
  processInstanceId: "process_everyday_speed",
  scope: {
    tenantId: "tenant_everyday_speed",
    userId: "user_everyday_speed",
    workspaceId: "workspace_everyday_speed",
  },
  sessionId: "session_everyday_speed",
  transport: "electron-ipc",
};

const testEncryption: FounderRuntimeEncryption = {
  decryptString: (buffer) => buffer.toString("utf8"),
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  isEncryptionAvailable: () => true,
};

function makeWikimediaFetchMock(options?: {
  readonly delayMs?: number;
  readonly failFirstSearchEmpty?: boolean;
  readonly onQuery?: (query: string) => void;
}): typeof fetch {
  let searchAttempts = 0;
  return async (input) => {
    const url = String(input);
    if (options?.delayMs && options.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    if (url.includes("list=search")) {
      searchAttempts += 1;
      const parsed = new URL(url);
      const q = parsed.searchParams.get("srsearch") ?? "";
      options?.onQuery?.(q);
      if (options?.failFirstSearchEmpty && searchAttempts === 1) {
        return new Response(JSON.stringify({ query: { search: [] } }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          query: { search: [{ title: "Alnwick Castle" }] },
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    if (url.includes("prop=pageimages")) {
      return new Response(
        JSON.stringify({
          query: {
            pages: {
              "101": {
                description: "Castle in Northumberland, England",
                fullurl: "https://en.wikipedia.org/wiki/Alnwick_Castle",
                images: [
                  { title: "File:Alnwick_Castle_exterior.jpg" },
                  { title: "File:Alnwick_Castle_courtyard.jpg" },
                ],
                thumbnail: {
                  source:
                    "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a1/Alnwick_Castle_lead.jpg/400px-Alnwick_Castle_lead.jpg",
                },
                title: "Alnwick Castle",
              },
            },
          },
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    if (url.includes("prop=imageinfo")) {
      return new Response(
        JSON.stringify({
          query: {
            pages: {
              "201": {
                imageinfo: [
                  {
                    height: 600,
                    mime: "image/jpeg",
                    thumburl:
                      "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b2/Alnwick_Castle_exterior.jpg/400px-Alnwick_Castle_exterior.jpg?utm_source=wiki",
                    width: 800,
                  },
                ],
                title: "File:Alnwick_Castle_exterior.jpg",
              },
            },
          },
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    }
    throw new Error(`Unexpected non-Wikipedia fetch URL in mock: ${url}`);
  };
}

function makeEvidence(
  sourceId: string,
  locator: string,
  title: string,
  content: string,
): ResearchEvidence {
  const citation: SourceCitation = {
    checksum: "b".repeat(64),
    classification: "public",
    locator,
    permissionStatus: "active",
    sourceId,
    title,
    versionId: "v_1",
  };
  return {
    citation,
    classification: "public",
    content,
    provider: "duckduckgo",
    score: 1,
  };
}

function serializedRequestText(request: ModelRequest): string {
  return request.messages
    .flatMap((msg) =>
      msg.content.map((block) =>
        block.type === "text"
          ? block.text
          : block.type === "tool_result"
            ? block.content
            : "",
      ),
    )
    .join("\n");
}

test("Item 1: gallery cards keep ONLY validated HTTPS Wikimedia URLs (zero inline data:image) and sanitizer strips legacy 420k-char dataUrl/thumbDataUrl", async () => {
  const hugeBase64 = "A".repeat(420_000);
  const fakeDataUrl = `data:image/jpeg;base64,${hugeBase64}`;

  // validateGalleryCardPayload must NEVER retain dataUrl or thumbDataUrl:
  const validated = validateGalleryCardPayload({
    images: [
      {
        alt: "Alnwick Castle",
        attribution: "Wikipedia · Wikimedia Commons",
        dataUrl: fakeDataUrl,
        sourceTitle: "Alnwick Castle",
        sourceUrl: "https://en.wikipedia.org/wiki/Alnwick_Castle",
        thumbDataUrl: fakeDataUrl,
        url: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Alnwick_Castle.jpg",
      },
    ],
    schemaVersion: 1,
    title: "Alnwick Castle",
  });
  assert.ok(validated);
  assert.equal(validated.images.length, 1);
  assert.equal(validated.images[0]?.dataUrl, undefined);
  assert.equal("thumbDataUrl" in (validated.images[0] ?? {}), false);
  assert.equal(
    JSON.stringify(validated).includes("data:image"),
    false,
    "Validated gallery payload must never contain inline data:image",
  );

  // fetchPublicPlaceGalleryV1 must NEVER download or embed inline data:image:
  const requestedUrls: string[] = [];
  const wikiMock = makeWikimediaFetchMock();
  const card = await fetchPublicPlaceGalleryV1("Alnwick Castle", {
    fetchImplementation: async (input, init) => {
      requestedUrls.push(String(input));
      return wikiMock(input, init);
    },
    includeInlineDataUrls: true,
  });
  assert.ok(card);
  assert.equal(card.kind, "teyrin-gallery");
  assert.equal(card.payload.images.length, 2);
  assert.equal(card.blockText.includes("data:image"), false);
  assert.equal(
    requestedUrls.some((url) => url.includes("upload.wikimedia.org")),
    false,
    "fetchPublicPlaceGalleryV1 must not download raw image binaries to base64-encode them",
  );
  assert.ok(
    card.payload.images.every(
      (img) =>
        (img.url.startsWith("https://upload.wikimedia.org/") ||
          img.url.startsWith("https://thumb.wikimedia.org/")) &&
        !img.url.includes("?") &&
        img.dataUrl === undefined,
    ),
  );

  // Surgical cleaner strips ONLY legacy ` ```teyrin-gallery ` blocks while
  // leaving EVERY character outside `teyrin-gallery` blocks 100% byte-for-byte unchanged!
  const cssCode = [
    ".badge { background: url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB); }",
    ".icon { background-image: url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'><circle r='4'/></svg>\"); }",
  ].join("\n");
  const htmlCode =
    '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" alt="Inline logo">';
  const tsCode =
    'export function isPngDataUri(src: string): boolean { return src.startsWith("data:image/png;base64,"); }';
  const jsonCode = JSON.stringify(
    {
      dataUrl: "data:image/png;base64,AAAA1234",
      thumbDataUrl: "https://cdn.example.com/thumb.jpg",
    },
    null,
    2,
  );

  // All 4 code/data snippets pass through stripInlineDataImagesFromText 100% byte-for-byte unchanged!
  assert.equal(stripInlineDataImagesFromText(cssCode), cssCode);
  assert.equal(stripInlineDataImagesFromText(htmlCode), htmlCode);
  assert.equal(stripInlineDataImagesFromText(tsCode), tsCode);
  assert.equal(stripInlineDataImagesFromText(jsonCode), jsonCode);

  const legacyGalleryMarkdown = [
    "Dogs are welcome in selected areas of Alnwick Castle.",
    "",
    "```teyrin-gallery",
    JSON.stringify({
      images: [
        {
          alt: "Alnwick Castle",
          dataUrl: fakeDataUrl,
          thumbDataUrl: fakeDataUrl,
          url: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Alnwick.jpg",
        },
        {
          alt: "Dropped non-HTTPS image",
          url: "http://insecure.example.com/photo.jpg",
        },
        {
          alt: "Dropped inline data URI",
          url: "data:image/png;base64,iVBORw0KGgo=",
        },
      ],
      schemaVersion: 1,
      title: "Alnwick Castle",
    }),
    "```",
    "",
    "```css",
    cssCode,
    "```",
    "",
    "Nearby alternative: Bamburgh Beach.",
  ].join("\n");

  const sanitized = stripInlineDataImagesFromText(legacyGalleryMarkdown);
  assert.equal(stripLegacyDataImageUrls(legacyGalleryMarkdown), sanitized);
  assert.equal(sanitized.includes(fakeDataUrl), false);
  assert.equal(sanitized.includes("thumbDataUrl"), false);
  assert.equal(sanitized.includes("insecure.example.com"), false);
  assert.ok(
    sanitized.includes(
      "https://upload.wikimedia.org/wikipedia/commons/a/a1/Alnwick.jpg",
    ),
    "Sanitizer must preserve validated HTTPS Wikimedia URLs inside teyrin-gallery",
  );
  assert.ok(
    sanitized.includes(cssCode),
    "CSS data:image and inline SVG outside teyrin-gallery must remain 100% byte-for-byte unchanged",
  );
  assert.ok(sanitized.includes("Nearby alternative: Bamburgh Beach."));
  assert.ok(sanitized.length < 2_000, "420k-char base64 bloat must be removed");

  // Finding 1: ModelRequest sanitizer cleans ONLY role === "assistant" text
  // blocks containing `teyrin-gallery`, and NEVER touches role === "user",
  // role === "system", tool_result blocks, or vision image attachment blocks!
  const req: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req_sanitize_test",
    messages: [
      {
        content: [{ text: `System rules with ${tsCode}`, type: "text" }],
        id: "m_system_code",
        role: "system",
        sourceTrust: "verified",
      },
      {
        content: [
          {
            text: `Fix this CSS and HTML:\n${cssCode}\n${htmlCode}\n${tsCode}\n${jsonCode}`,
            type: "text",
          },
          {
            mediaType: "image/png",
            type: "image",
            url: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
        id: "m_user_code_and_vision",
        role: "user",
        sourceTrust: "user",
      },
      {
        content: [{ text: legacyGalleryMarkdown, type: "text" }],
        id: "m_assistant_legacy",
        role: "assistant",
        sourceTrust: "verified",
      },
      {
        content: [
          {
            content: cssCode,
            name: "code.read",
            status: "success",
            toolCallId: "tc_css",
            truncated: false,
            type: "tool_result",
          },
          {
            content: htmlCode,
            name: "code.read",
            status: "success",
            toolCallId: "tc_html",
            truncated: false,
            type: "tool_result",
          },
          {
            content: tsCode,
            name: "code.read",
            status: "success",
            toolCallId: "tc_ts",
            truncated: false,
            type: "tool_result",
          },
          {
            content: jsonCode,
            name: "code.read",
            status: "success",
            toolCallId: "tc_json",
            truncated: false,
            type: "tool_result",
          },
        ],
        id: "m_tool_files",
        role: "tool",
        sourceTrust: "external",
      },
    ],
    model: "haiku",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      minContextTokens: 100,
    },
    role: "planner",
    taskId: "task_sanitize_test",
  };
  for (const cleanedReq of [
    sanitizeModelRequestInlineDataImages(req),
    sanitizeProviderToolResultMessages(req),
  ]) {
    // System message untouched:
    assert.equal(
      cleanedReq.messages[0]?.content[0]?.type === "text"
        ? cleanedReq.messages[0].content[0].text
        : "",
      `System rules with ${tsCode}`,
    );
    // User text with CSS/HTML/TS/JSON 100% byte-for-byte unchanged:
    assert.equal(
      cleanedReq.messages[1]?.content[0]?.type === "text"
        ? cleanedReq.messages[1].content[0].text
        : "",
      `Fix this CSS and HTML:\n${cssCode}\n${htmlCode}\n${tsCode}\n${jsonCode}`,
    );
    // Real vision attachment block stays untouched:
    const visionBlock = cleanedReq.messages[1]?.content[1];
    assert.equal(visionBlock?.type, "image");
    assert.equal(
      visionBlock && visionBlock.type === "image" ? visionBlock.url : "",
      "data:image/png;base64,iVBORw0KGgo=",
    );
    // Assistant legacy teyrin-gallery base64 IS stripped while CSS outside fence stays intact:
    const assistantText =
      cleanedReq.messages[2]?.content[0]?.type === "text"
        ? cleanedReq.messages[2].content[0].text
        : "";
    assert.equal(assistantText.includes(fakeDataUrl), false);
    assert.equal(assistantText.includes("insecure.example.com"), false);
    assert.ok(
      assistantText.includes(
        "https://upload.wikimedia.org/wikipedia/commons/a/a1/Alnwick.jpg",
      ),
    );
    assert.ok(assistantText.includes(cssCode));
    // All 4 tool_result code files (CSS, HTML, TS, JSON) reach the AI 100% UNCHANGED!
    const toolBlocks = cleanedReq.messages[3]?.content ?? [];
    assert.equal(
      toolBlocks[0]?.type === "tool_result" ? toolBlocks[0].content : "",
      cssCode,
    );
    assert.equal(
      toolBlocks[1]?.type === "tool_result" ? toolBlocks[1].content : "",
      htmlCode,
    );
    assert.equal(
      toolBlocks[2]?.type === "tool_result" ? toolBlocks[2].content : "",
      tsCode,
    );
    assert.equal(
      toolBlocks[3]?.type === "tool_result" ? toolBlocks[3].content : "",
      jsonCode,
    );
  }
});

test("Item 1 + Item 2B + Item 3 + Item 5 end-to-end: 'Can dogs go to Alnwick castle' runs parallel public prefetch + Wikimedia -> 1 fast AI call with tools omitted, ZERO saved names in queries, HTTPS-only photos, and ZERO data:image on follow-up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-everyday-fastpath-"));
  const originalFetch = globalThis.fetch;
  const originalConsoleInfo = console.info;
  const timingLogs: unknown[] = [];
  setStepTimingDirectory(dir);

  try {
    const searchQueries: string[] = [];
    const wikiQueries: string[] = [];
    const dispatchedRequests: {
      readonly model: string;
      readonly request: ModelRequest;
      readonly toolCount: number;
    }[] = [];

    const wikiMock = makeWikimediaFetchMock({
      delayMs: 180, // 3x180=540ms > old 350ms cutoff, with safe headroom under 2.0s cutoff on loaded CI!
      onQuery: (q) => wikiQueries.push(q),
    });

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("en.wikipedia.org")) {
        return wikiMock(input, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    console.info = (...args: unknown[]) => {
      if (args[0] === "[chat-timing]") {
        timingLogs.push(args[1]);
      }
    };

    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createDuckDuckGoAdapter: (_fetch, limits) =>
          createDuckDuckGoAdapter(
            withoutExa(async (input) => {
              const parsed = new URL(String(input));
              const q = parsed.searchParams.get("q") ?? "";
              searchQueries.push(q);
              if (q.toLowerCase().includes("alternatives")) {
                return new Response(
                  `<html><body><div class="result"><a class="result__a" href="https://www.visitnorthumberland.com/dog-friendly-alnwick">Dog-friendly walks near Alnwick</a><a class="result__snippet">Alnwick Castle nearby dog friendly alternatives include Hulne Park, Cragside trails, and Bamburgh Beach.</a></div></body></html>`,
                  { headers: { "content-type": "text/html" }, status: 200 },
                );
              }
              return new Response(
                `<html><body><div class="result"><a class="result__a" href="https://www.alnwickcastle.com/faqs">Alnwick Castle FAQs | Visitor Info</a><a class="result__snippet">Only assistance dogs are allowed inside Alnwick Castle grounds; pet dogs cannot enter the castle or courtyard.</a></div></body></html>`,
                { headers: { "content-type": "text/html" }, status: 200 },
              );
            }),
            limits,
          ),
        createLocalCliAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            dispatchedRequests.push({
              model: request.model,
              request,
              toolCount: request.tools?.length ?? 0,
            });
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            const replyText =
              dispatchedRequests.length === 1
                ? "No, only assistance dogs are allowed inside Alnwick Castle (https://www.alnwickcastle.com/faqs). Nearby Hulne Park and Bamburgh Beach are great dog-friendly alternatives for Mylo."
                : "Hulne Park is about five minutes from the castle and welcomes dogs on leads.";
            yield {
              delta: { text: replyText, type: "text" as const },
              index: 0,
              requestId: request.id,
              type: "response.delta",
            };
            yield {
              content: [{ text: replyText, type: "text" as const }],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 28,
                promptTokens: 110,
                totalTokens: 138,
              },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "agy",
            displayName: "Google Antigravity (Subscription)",
            id: "antigravity-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              {
                contextTokens: 1_000_000,
                id: "antigravity-cli-default",
                isDefault: true,
                label: "Antigravity Default",
                tier: "strong",
              },
              {
                contextTokens: 1_000_000,
                id: "gemini-4-hydrogen-low",
                label: "Gemini 4 Hydrogen (Low)",
                tier: "fast",
              },
            ],
            path: "/usr/bin/agy",
            version: "1.6.4",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        // Warm sessions globally ON — must NOT block fast model on everyday chats with no open folder!
        nativeCliSessionsEnabled: true,
      },
    );

    // Seed saved household memories (must NEVER leak into search or Wikimedia queries!).
    runtime.remember({ pinned: true, text: "Our dog is called Mylo." });
    runtime.remember({
      pinned: true,
      text: "Our daughters are Maeve and Etta.",
    });
    runtime.remember({ pinned: true, text: "We live near Consett." });

    const convId = runtime.reserveAttachmentConversation();
    let completedContent = "";
    const citations: string[] = [];
    for await (const event of runtime.streamChat({
      conversationId: convId,
      prompt: "Can dogs go to Alnwick castle",
      routeId: "antigravity-cli",
    })) {
      if (event.type === "chat.citation" && event.citation?.citation) {
        citations.push(event.citation.citation.locator);
      }
      if (
        event.type === "chat.completed" &&
        typeof event.content === "string"
      ) {
        completedContent = event.content;
      }
    }

    // 1. Parallel prefetch ran 1-2 strictly public searches with ZERO personal names!
    assert.equal(searchQueries.length, 2);
    for (const q of [...searchQueries, ...wikiQueries]) {
      assert.doesNotMatch(
        q,
        /\b(?:Mylo|Maeve|Etta|Consett)\b/iu,
        `Saved personal details must NEVER leak into outbound query: "${q}"`,
      );
    }

    // 2. Wikimedia queried exact place name ONLY (never "Alnwick Castle FAQs"):
    assert.ok(wikiQueries.length >= 1);
    assert.ok(
      wikiQueries.every((q) => /^Alnwick [Cc]astle$/u.test(q)),
      `Expected exact place name only, got: ${JSON.stringify(wikiQueries)}`,
    );

    // 3. EXACTLY ONE fast AI call with tools omitted:
    assert.equal(dispatchedRequests.length, 1);
    assert.equal(dispatchedRequests[0]?.model, "gemini-4-hydrogen-low");
    assert.equal(
      dispatchedRequests[0]?.toolCount,
      0,
      "Fast-path everyday factual turn must omit tools on the single AI call",
    );

    // 4. Citations emitted + Wikimedia photo gallery attached despite 450ms lookup (> old 350ms cutoff) + ZERO data:image:
    assert.ok(
      citations.some((url) => url.includes("alnwickcastle.com")),
      `Expected prefetched alnwickcastle.com citation, got: ${JSON.stringify(citations)}`,
    );
    assert.ok(
      completedContent.includes("```teyrin-gallery"),
      "Gallery card must not be dropped at 350ms when answer finishes fast",
    );
    assert.ok(
      completedContent.includes("https://upload.wikimedia.org/"),
      "Gallery card must use validated HTTPS Wikimedia URLs",
    );
    assert.equal(
      completedContent.includes("data:image"),
      false,
      "Reply with photos must contain ZERO inline data:image",
    );

    // 5. Timing telemetry logged non-sensitive aiCalls=1 and modelTier="fast":
    assert.ok(timingLogs.length >= 1);
    const firstTimingLog = timingLogs[0] as Record<string, unknown>;
    assert.equal(firstTimingLog["aiCalls"], 1);
    assert.equal(firstTimingLog["modelTier"], "fast");
    assert.equal(firstTimingLog["fastPath"], true);

    const timingsPath = join(dir, "timings.jsonl");
    const timingEntries = readFileSync(timingsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const chatTiming = timingEntries.find((entry) => entry["job"] === "chat");
    assert.ok(chatTiming);
    const timedTools = (chatTiming["tools"] ?? []) as readonly {
      readonly category: string;
    }[];
    assert.ok(
      timedTools.some((t) => t.category === "ai.fast"),
      `Expected ai.fast recorded in timings.jsonl, got: ${JSON.stringify(timedTools)}`,
    );

    // 6. Follow-up turn (after answer with photos) sends ZERO data:image to the AI model!
    for await (const event of runtime.streamChat({
      conversationId: convId,
      prompt: "How far is Hulne Park from there?",
      routeId: "antigravity-cli",
    })) {
      void event;
    }
    assert.equal(dispatchedRequests.length, 2);
    assert.equal(
      serializedRequestText(dispatchedRequests[1]!.request).includes(
        "data:image",
      ),
      false,
      "Follow-up model request after answer with photos must contain ZERO data:image",
    );
    assert.equal(
      dispatchedRequests[1]?.model,
      "gemini-4-hydrogen-low",
      "Casual follow-up must stay on fast model tier",
    );

    runtime.close();
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalConsoleInfo;
    setStepTimingDirectory(undefined);
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Item 1 legacy history regression: pre-existing saved chat with 420k-char dataUrl/thumbDataUrl sends ZERO data:image on follow-up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-legacy-history-sanitize-"));
  try {
    const seenRequests: ModelRequest[] = [];
    const makeRuntime = () =>
      FounderDesktopRuntime.create(dir, testSession, undefined, 1, undefined, {
        createLocalCliAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            seenRequests.push(request);
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            const replyText =
              seenRequests.length === 1
                ? "Cragside is lovely for walks."
                : "Parking is right by the visitor centre.";
            yield {
              content: [{ text: replyText, type: "text" as const }],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 12,
                promptTokens: 40,
                totalTokens: 52,
              },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "claude",
            displayName: "Claude (Subscription)",
            id: "claude-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              {
                contextTokens: 200_000,
                id: "claude-cli-default",
                isDefault: true,
                label: "Claude Default",
                tier: "strong",
              },
              {
                contextTokens: 200_000,
                id: "haiku",
                label: "Claude Haiku",
                tier: "fast",
              },
            ],
            path: "/usr/bin/claude",
            version: "2.1.0",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      });

    const runtime1 = await makeRuntime();
    runtime1.setWebResearchPreference("off");
    const convId = runtime1.reserveAttachmentConversation();
    for await (const event of runtime1.streamChat({
      conversationId: convId,
      prompt: "Tell me about Cragside",
      routeId: "claude-cli",
    })) {
      void event;
    }
    runtime1.close();

    // Simulate a legacy saved conversation in SQLite whose assistant message
    // had a ~420k-char inline base64 dataUrl + thumbDataUrl embedded in teyrin-gallery:
    const keyBase64 = testEncryption.decryptString(
      readFileSync(join(dir, "secure", "founder-state-key.enc")),
    );
    const key = Buffer.from(keyBase64, "base64");
    const localState = new LocalStateStore({
      databasePath: join(dir, "secure", "founder-state.sqlite"),
      keyProvider: {
        getProfileKey: () => ({ key, keyId: "founder-alpha-v1" }),
      },
      profileId: "founder-alpha",
    });
    const founderState = new FounderStateRepository(
      localState,
      testSession.scope,
    );
    const savedConv = founderState.loadConversation(convId);
    const assistantEntry = savedConv
      .project(testSession.scope, convId)
      .find((entry) => entry.message.role === "assistant");
    assert.ok(assistantEntry);
    const legacyContent = [
      "Cragside is lovely for walks.",
      "",
      "```teyrin-gallery",
      JSON.stringify({
        images: [
          {
            alt: "Cragside",
            dataUrl: `data:image/jpeg;base64,${"Z".repeat(420_000)}`,
            thumbDataUrl: `data:image/jpeg;base64,${"Y".repeat(12_000)}`,
            url: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Cragside.jpg",
          },
        ],
        schemaVersion: 1,
        title: "Cragside",
      }),
      "```",
    ].join("\n");
    savedConv.correctMessage(
      testSession.scope,
      convId,
      assistantEntry.eventId,
      { ...assistantEntry.message, content: legacyContent },
      "Simulate legacy inline base64 gallery history",
    );
    founderState.saveConversation(savedConv, convId);
    localState.close();

    // Reopen runtime and send Turn 2 follow-up: legacy base64 MUST be stripped
    // before context budgeting AND before reaching the AI model!
    const runtime2 = await makeRuntime();
    for await (const event of runtime2.streamChat({
      conversationId: convId,
      prompt: "Where is parking there?",
      routeId: "claude-cli",
    })) {
      void event;
    }

    assert.equal(seenRequests.length, 2);
    const turn2Payload = serializedRequestText(seenRequests[1]!);
    assert.equal(turn2Payload.toLowerCase().includes("data:image"), false);
    assert.equal(turn2Payload.includes("thumbDataUrl"), false);
    assert.ok(
      turn2Payload.includes("Cragside is lovely for walks."),
      "Surrounding conversation history prose must be preserved",
    );
    assert.ok(
      turn2Payload.includes(
        "https://upload.wikimedia.org/wikipedia/commons/a/a1/Cragside.jpg",
      ),
      "Validated HTTPS Wikimedia URL should be preserved when base64 is stripped",
    );
    assert.ok(
      turn2Payload.length < 30_000,
      "Follow-up prompt must not carry 420k-char base64 bloat",
    );

    runtime2.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Item 2A: web.search is removed immediately from tool registry once maxSearches is reached (unit + end-to-end loop)", async () => {
  // 1. Unit check on WebResearchSessionV1 + createWebResearchToolRegistryV1:
  const session = new WebResearchSessionV1({
    fetchPublicSource: async () => {
      throw new Error("unused");
    },
    initialClassification: "internal",
    initialConsentGranted: true,
    initialOptions: { domains: [], maxResults: 3 } satisfies WebSearchOptionsV1,
    limits: {
      maxBytes: 100_000,
      maxContentCharacters: 2_000,
      maxCostMilliUsd: 50,
      maxFetches: 2,
      maxSearches: 2,
      maxWallClockMs: 10_000,
    },
    now: () => 1_000,
    search: async (query) => [
      makeEvidence(
        `src_${query.length}`,
        `https://example.org/${query.length}`,
        `Title ${query}`,
        `Snippet for ${query}`,
      ),
    ],
    sessionId: "web_remove_on_cap",
    userPrompt: "Check park hours",
  });
  const registry = createWebResearchToolRegistryV1(session, 8_000);
  assert.deepEqual(
    registry
      .entries({ classification: "internal", round: 1 })
      .map((t) => t.name),
    ["web.search", "web.fetch"],
  );

  await session.search(
    { query: "first query alpha" } as JsonObject,
    undefined,
    {
      toolCallId: "cap_1",
    },
  );
  assert.equal(session.hasRemainingSearches(), true);
  assert.deepEqual(
    registry
      .entries({ classification: "internal", round: 2 })
      .map((t) => t.name),
    ["web.search", "web.fetch"],
  );

  await session.search(
    { query: "second query beta" } as JsonObject,
    undefined,
    { toolCallId: "cap_2" },
  );
  assert.equal(session.hasRemainingSearches(), false);
  // web.search MUST be gone immediately while web.fetch stays available!
  assert.deepEqual(
    registry
      .entries({ classification: "internal", round: 3 })
      .map((t) => t.name),
    ["web.fetch"],
  );
  session.seal();

  // 2. End-to-end check: once 4 everyday searches finish across rounds 1 & 2,
  //    round 3's ModelRequest.tools does NOT offer web.search at all!
  const dir = mkdtempSync(join(tmpdir(), "teyrin-web-remove-e2e-"));
  try {
    let round = 0;
    const toolsByRound: (readonly string[])[] = [];
    let searchSeq = 0;
    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createDuckDuckGoAdapter: (_fetch, limits) =>
          createDuckDuckGoAdapter(
            withoutExa(async () => {
              searchSeq += 1;
              return new Response(
                `<html><body><div class="result"><a class="result__a" href="https://example.org/p${searchSeq}">Info ${searchSeq}</a><a class="result__snippet">Detail ${searchSeq}</a></div></body></html>`,
                { headers: { "content-type": "text/html" }, status: 200 },
              );
            }),
            limits,
          ),
        createLocalCliAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            round += 1;
            toolsByRound.push((request.tools ?? []).map((t) => t.name));
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            if (round === 1) {
              const calls = [
                {
                  argumentsJson: JSON.stringify({
                    query: "hexham market days alpha",
                  }),
                  id: "c_r1_1",
                  name: "web.search",
                  type: "tool_call" as const,
                },
                {
                  argumentsJson: JSON.stringify({
                    query: "corbridge riverside walks beta",
                  }),
                  id: "c_r1_2",
                  name: "web.search",
                  type: "tool_call" as const,
                },
                {
                  argumentsJson: JSON.stringify({
                    query: "northumberland steam railway gamma",
                  }),
                  id: "c_r1_3",
                  name: "web.search",
                  type: "tool_call" as const,
                },
              ];
              yield {
                content: calls,
                finishReason: "tool_call" as const,
                model: request.model,
                occurredAt: new Date().toISOString(),
                provider: policy.endpointProfile.id,
                requestId: request.id,
                type: "response.completed",
                usage: {
                  completionTokens: 20,
                  promptTokens: 80,
                  totalTokens: 100,
                },
              };
              return;
            }
            if (round === 2) {
              const calls = [
                {
                  argumentsJson: JSON.stringify({
                    query: "derwent reservoir car park delta",
                  }),
                  id: "c_r2_1",
                  name: "web.search",
                  type: "tool_call" as const,
                },
              ];
              yield {
                content: calls,
                finishReason: "tool_call" as const,
                model: request.model,
                occurredAt: new Date().toISOString(),
                provider: policy.endpointProfile.id,
                requestId: request.id,
                type: "response.completed",
                usage: {
                  completionTokens: 10,
                  promptTokens: 100,
                  totalTokens: 110,
                },
              };
              return;
            }
            yield {
              content: [
                {
                  text: "Here is your answer from the gathered results (https://example.org/p1).",
                  type: "text" as const,
                },
              ],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 15,
                promptTokens: 120,
                totalTokens: 135,
              },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "agy",
            displayName: "Google Antigravity (Subscription)",
            id: "antigravity-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              {
                contextTokens: 1_000_000,
                id: "antigravity-cli-default",
                isDefault: true,
                label: "Antigravity Default",
                tier: "strong",
              },
              {
                contextTokens: 1_000_000,
                id: "gemini-4-hydrogen-low",
                label: "Gemini 4 Hydrogen (Low)",
                tier: "fast",
              },
            ],
            path: "/usr/bin/agy",
            version: "1.6.4",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );

    const convId = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: convId,
      prompt: "What's good to do around Hexham and Corbridge this weekend?",
      routeId: "antigravity-cli",
    })) {
      void event;
    }

    assert.equal(toolsByRound.length, 3);
    assert.ok(toolsByRound[0]?.includes("web.search"));
    assert.ok(toolsByRound[1]?.includes("web.search"));
    assert.equal(
      toolsByRound[2]?.includes("web.search"),
      false,
      "Once the 4-search limit is reached, web.search must be removed immediately from the next round's tools",
    );

    runtime.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Item 2B guardrails & fallbacks: respects consent settings ('ask'/'off'), blocks private/connector/weather/coding prompts, and falls back to tool loop when key fact is missing", async () => {
  const baseInput = {
    attachedImagesCount: 0,
    classification: "internal" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    reviewOnly: false,
    scheduledReadOnly: false,
  };

  // Positive matches:
  const castlePlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Can dogs go to Alnwick castle",
  });
  assert.ok(castlePlan);
  assert.equal(castlePlan.placeSubject, "Alnwick castle");
  assert.equal(castlePlan.queries.length, 2);

  const cragsidePlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Are dogs allowed at Cragside?",
  });
  assert.ok(cragsidePlan);
  assert.equal(
    cragsidePlan.placeSubject,
    undefined,
    "Non-landmark venue must wait for public attraction-site confirmation before Wikimedia lookup",
  );
  assert.equal(cragsidePlan.queries.length, 2);

  // Negative blocks (privacy, connectors, pure weather, deep research, personal relations, addresses):
  for (const blockedPrompt of [
    "What's the weather in Alnwick tomorrow?",
    "Check my email to see if dogs can go to Alnwick Castle",
    "Compare Alnwick Castle vs Bamburgh Castle for a full day itinerary",
    "Can dogs go to my mum's house?",
    "Can dogs go to 14 Oak Street?",
    "Can dogs go to NE46 1AA?",
    "Can dogs go to Hexham Hospital?",
    "What's to do near Sarah's flat",
    "What's to do near my house?",
    "Remember that Mylo loves beaches",
  ]) {
    assert.equal(
      planQuickEverydayPublicPrefetchV1({
        ...baseInput,
        prompt: blockedPrompt,
      }),
      undefined,
      `Prompt must NOT trigger quick public prefetch: "${blockedPrompt}"`,
    );
  }
  const consettGuidePlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "What's to do near consett",
  });
  assert.ok(consettGuidePlan);
  assert.equal(consettGuidePlan.factKind, "recommendations");
  assert.equal(consettGuidePlan.placeSubject, "consett");
  assert.equal(consettGuidePlan.queries.length, 2);
  assert.ok(consettGuidePlan.queries.every((q) => /consett/iu.test(q)));
  assert.equal(
    planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      isPrivate: true,
      prompt: "Can dogs go to Alnwick castle",
    }),
    undefined,
  );
  assert.equal(
    planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      classification: "confidential",
      prompt: "Can dogs go to Alnwick castle",
    }),
    undefined,
  );
  assert.equal(
    planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      googleWorkspaceIsolated: true,
      prompt: "Can dogs go to Alnwick castle",
    }),
    undefined,
  );

  // End-to-end: 'ask' consent setting -> ZERO unsolicited prefetch searches;
  // missing key fact in prefetch -> falls back to normal tool loop with tools offered!
  const dir = mkdtempSync(join(tmpdir(), "teyrin-prefetch-fallback-"));
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input, init) => {
      if (String(input).includes("en.wikipedia.org")) {
        return makeWikimediaFetchMock()(input, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    let searchCount = 0;
    const seenToolCounts: number[] = [];
    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createDuckDuckGoAdapter: (_fetch, limits) =>
          createDuckDuckGoAdapter(
            withoutExa(async () => {
              searchCount += 1;
              // Return irrelevant result missing key facts ("dog" / "alnwick") to force fallback!
              return new Response(
                `<html><body><div class="result"><a class="result__a" href="https://example.org/unrelated">Unrelated page</a><a class="result__snippet">Completely unrelated gardening notes.</a></div></body></html>`,
                { headers: { "content-type": "text/html" }, status: 200 },
              );
            }),
            limits,
          ),
        createLocalCliAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            seenToolCounts.push(request.tools?.length ?? 0);
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            yield {
              content: [{ text: "Fallback response.", type: "text" as const }],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: { completionTokens: 4, promptTokens: 20, totalTokens: 24 },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "agy",
            displayName: "Google Antigravity (Subscription)",
            id: "antigravity-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              {
                contextTokens: 1_000_000,
                id: "antigravity-cli-default",
                isDefault: true,
                label: "Antigravity Default",
                tier: "strong",
              },
              {
                contextTokens: 1_000_000,
                id: "gemini-4-hydrogen-low",
                label: "Gemini 4 Hydrogen (Low)",
                tier: "fast",
              },
            ],
            path: "/usr/bin/agy",
            version: "1.6.4",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );

    // 1. Consent = "ask": must NEVER fire unsolicited prefetch searches!
    runtime.setWebResearchPreference("ask");
    const convAsk = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: convAsk,
      prompt: "Can dogs go to Alnwick castle",
      routeId: "antigravity-cli",
    })) {
      void event;
    }
    assert.equal(
      searchCount,
      0,
      "webResearchPreference='ask' must prevent automatic prefetch searches",
    );
    assert.ok(
      (seenToolCounts[0] ?? 0) > 0,
      "Normal tool loop must remain intact when consent is 'ask'",
    );

    // 2. Consent = "automatic" but prefetched results miss key facts -> falls back to normal tool loop with tools!
    runtime.setWebResearchPreference("automatic");
    const convFallback = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: convFallback,
      prompt: "Can dogs go to Alnwick castle",
      routeId: "antigravity-cli",
    })) {
      void event;
    }
    assert.ok(searchCount >= 1);
    assert.ok(
      (seenToolCounts[1] ?? 0) > 0,
      "When prefetched snippets miss key facts, runtime must fall back to the normal tool loop with tools offered",
    );

    runtime.close();
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Item 3: fast model tier survives versioned fast model IDs on follow-up, discovered fast CLI models, and everyday 4-search cap with confidential screenshots", async () => {
  // 1. localCliFastModelFor & tier classification helpers:
  assert.equal(localCliFastModelFor("claude-cli"), "haiku");
  assert.equal(
    localCliFastModelFor("claude-cli", [
      "claude-cli-default",
      "claude-3-5-haiku-latest",
    ]),
    "claude-3-5-haiku-latest",
    "Must discover fast-tier models in permittedModels when static slug is absent",
  );
  assert.equal(
    isFastTierModelV1("claude-cli", "claude-haiku-4-5-20251001"),
    true,
  );
  assert.equal(
    classifyModelTierForTelemetry("claude-cli", "claude-haiku-4-5-20251001"),
    "fast",
  );
  assert.equal(
    classifyModelTierForTelemetry("claude-cli", "claude-cli-default"),
    "strong",
  );
  assert.equal(
    classifyModelTierForTelemetry("antigravity-cli", "gemini-4-hydrogen-low"),
    "fast",
  );
  assert.equal(
    classifyModelTierForTelemetry("antigravity-cli", "gemini-4-neon-high"),
    "strong",
  );

  // 2. rtWebResearchSession keeps 4-search cap on everyday confidential-image turns while preserving F01 on confidential prompts:
  const dir = mkdtempSync(join(tmpdir(), "teyrin-fast-tier-audit-"));
  try {
    let searchNum = 0;
    const makeCtx = () =>
      ({
        runtime: {
          getWebResearchState: () => ({
            configuredProfiles: ["duckduckgo"],
            preference: "automatic",
          }),
          prepareChatEvidence: () => ({
            decision: {
              consentPolicyVersion: "web-research-consent-v1",
              contractVersion: "2026-08-31",
              freshnessHorizonSeconds: 3_600,
              limits: {
                maxBytes: 500_000,
                maxCostMilliUsd: 50,
                maxRequests: 8,
                maxResults: 5,
                timeoutMs: 15_000,
              },
              publicWeb: "search",
              queryClassification: "internal",
              reasonCode: "automatic_web_available",
              researchProfileId: "duckduckgo",
              workspace: "none",
            },
          }),
        },
        state: {
          createDuckDuckGoAdapter: (_fetch: unknown, limits: unknown) =>
            createDuckDuckGoAdapter(
              withoutExa(async () => {
                searchNum += 1;
                return new Response(
                  `<html><body><div class="result"><a class="result__a" href="https://example.org/item${searchNum}">Item ${searchNum}</a><a class="result__snippet">Price £${800 + searchNum}</a></div></body></html>`,
                  { headers: { "content-type": "text/html" }, status: 200 },
                );
              }),
              limits as never,
            ),
          fetchPublicResearchSource: async () => {
            throw new Error("unused");
          },
          researchCache: new ResearchEvidenceCache(),
          secureDirectory: dir,
          session: testSession,
        },
      }) as unknown as FounderRuntimeContext;

    // Everyday screenshot turn (confidential image, non-coding) stays capped at 4 searches:
    const screenshotEveryday = rtWebResearchSession(
      makeCtx(),
      { prompt: "Any good?" },
      "confidential",
      "req_img_everyday",
      "task_img_everyday",
      undefined,
      true,
      true,
      true,
      { isCodingSession: false },
    );
    assert.ok(screenshotEveryday);
    assert.equal(screenshotEveryday.maxSearches, 4);
    screenshotEveryday.seal();

    // Real confidential prompt (without allowConfidentialPublicQueries) still returns undefined (F01 intact!):
    const blockedConfidential = rtWebResearchSession(
      makeCtx(),
      {
        prompt: "Summarise confidential payroll settlement",
        sensitivity: "confidential",
      },
      "confidential",
      "req_conf_blocked",
      "task_conf_blocked",
      undefined,
      true,
      false,
      true,
      { isCodingSession: false },
    );
    assert.equal(blockedConfidential, undefined);

    // 3. Multi-turn everyday chat where Turn 1 used a fast-tier variant ("gemini-4-hydrogen-medium")
    //    MUST keep Turn 2 on the fast tier ("gemini-4-hydrogen-low") instead of misclassifying Turn 1
    //    as a stronger model, AND nativeCliSessionsEnabled: true must NOT block fast tier with no folder!
    const requestedModels: string[] = [];
    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createLocalCliAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            requestedModels.push(request.model);
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            yield {
              content: [{ text: "Short answer.", type: "text" as const }],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: { completionTokens: 6, promptTokens: 20, totalTokens: 26 },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "agy",
            displayName: "Google Antigravity (Subscription)",
            id: "antigravity-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              {
                contextTokens: 1_000_000,
                id: "antigravity-cli-default",
                isDefault: true,
                label: "Antigravity Default",
                tier: "strong",
              },
              {
                contextTokens: 1_000_000,
                id: "gemini-4-hydrogen-low",
                label: "Gemini 4 Hydrogen (Low)",
                tier: "fast",
              },
              {
                contextTokens: 1_000_000,
                id: "gemini-4-hydrogen-medium",
                label: "Gemini 4 Hydrogen (Medium)",
                tier: "fast",
              },
            ],
            path: "/usr/bin/agy",
            version: "1.6.4",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        nativeCliSessionsEnabled: true,
      },
    );

    runtime.setWebResearchPreference("off");
    const convId = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: convId,
      modelId: "gemini-4-hydrogen-medium",
      prompt: "What is a nice walk near Hexham?",
      routeId: "antigravity-cli",
    })) {
      void event;
    }
    for await (const event of runtime.streamChat({
      conversationId: convId,
      prompt: "And is there a good cafe nearby?",
      routeId: "antigravity-cli",
    })) {
      void event;
    }
    assert.deepEqual(
      requestedModels,
      ["gemini-4-hydrogen-medium", "gemini-4-hydrogen-low"],
      "Follow-up turn after another fast-tier model variant must stay on fast model tier",
    );

    runtime.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Item 5: place photo lookup strips FAQ/visitor suffixes, preserves private-name protection, logs non-sensitive reason & retries once on transient empty miss", async () => {
  assert.equal(PLACE_GALLERY_COMPLETION_WAIT_MS, 2_000);

  // Suffix cleaning:
  assert.equal(cleanExactPlaceNameV1("Alnwick Castle FAQs"), "Alnwick Castle");
  assert.equal(
    cleanExactPlaceNameV1("Alnwick Castle FAQs | Visitor Info"),
    "Alnwick Castle",
  );
  assert.equal(
    cleanExactPlaceNameV1(
      "Dogs at Alnwick Castle - Frequently Asked Questions",
    ),
    "Alnwick Castle",
  );
  assert.equal(
    cleanExactPlaceNameV1("Plan your visit to Beamish Museum: Opening Times"),
    "Beamish Museum",
  );

  // Web search evidence with structured citations (real web.search output omits URLs from JSON!)
  // strips "FAQs" and extracts exact place name:
  assert.equal(
    extractPlaceGallerySubjectV1({
      prompt: "Can dogs go to Alnwick castle",
      webSearchEvidence: [
        {
          citations: [
            {
              title: "Alnwick Castle FAQs | Dogs & Visitor Information",
              url: "https://www.alnwickcastle.com/faqs",
            },
          ],
          content:
            '[{"title":"Alnwick Castle FAQs","snippet":"Only assistance dogs allowed."}]',
          query: "Alnwick Castle dogs allowed",
        },
      ],
    }),
    "Alnwick castle",
  );
  assert.equal(
    extractPlaceGallerySubjectV1({
      prompt: "Are dogs allowed at Cragside?",
      webSearchEvidence: [
        {
          citations: [
            {
              title: "Cragside FAQs | Visiting with Dogs | National Trust",
              url: "https://www.nationaltrust.org.uk/visit/north-east/cragside",
            },
          ],
          content: '[{"title":"Cragside FAQs","snippet":"Dogs on leads."}]',
          query: "Cragside dogs allowed",
        },
      ],
    }),
    "Cragside",
  );

  // Private names and sensitive topics MUST still return undefined:
  for (const blocked of [
    "Visiting Alex Morgan tomorrow with the kids",
    "Visiting Alex Hall tomorrow with the kids",
    "Visiting Grandma Sarah tomorrow",
    "Going to 14 Oak Street tomorrow",
    "divorce solicitor Hexham fees",
    "breast biopsy recovery walking",
  ]) {
    assert.equal(extractPlaceGallerySubjectV1({ prompt: blocked }), undefined);
  }

  // Transient empty search miss -> logs non-sensitive failure diagnostic and retries ONCE -> succeeds!
  const diagnostics: PlaceGalleryLookupDiagnosticV1[] = [];
  const queriedSubjects: string[] = [];
  const card = await fetchPublicPlaceGalleryV1("Alnwick Castle FAQs", {
    fetchImplementation: makeWikimediaFetchMock({
      failFirstSearchEmpty: true,
      onQuery: (q) => queriedSubjects.push(q),
    }),
    onDiagnostic: (entry) => diagnostics.push(entry),
    retryDelayMs: 5,
  });
  assert.ok(card, "Retry on transient empty miss must succeed");
  assert.deepEqual(
    queriedSubjects,
    ["Alnwick Castle", "Alnwick Castle"],
    "Both initial lookup and retry must query exact place name without FAQs",
  );
  assert.equal(diagnostics.length, 1);
  assert.deepEqual(diagnostics[0], {
    attempt: 1,
    reason: "empty_search",
    stage: "search",
  });
  assert.equal(card.blockText.includes("data:image"), false);
});

test("Finding 5: Cloud Sync updates cleanly (ZERO conflict_copy) for chats with user data:image code AND legacy assistant teyrin-gallery base64", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-finding5-sync-conflict-"));
  try {
    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );

    const userCodePrompt = [
      "Check this CSS and HTML icon:",
      "background: url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB);",
      '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB">',
    ].join("\n");
    const assistantCodeReply =
      'Looks good! Your JSON `"thumbDataUrl": "https://cdn.example.com/icon.png"` and `src.startsWith("data:image/png;base64,")` check are valid.';

    // 1. Save Chat A (user data:image code + assistant JSON/TS code)
    runtime.applyCloudSyncConversation({
      archived: false,
      id: "conv_code_data_uri",
      messages: [
        { content: userCodePrompt, role: "user" },
        { content: assistantCodeReply, role: "assistant" },
      ],
      pinned: false,
      projectId: null,
      title: "CSS data URI check",
      updatedAt: "2026-12-29T12:00:00.000Z",
    });

    // 2. Save Chat B (legacy assistant teyrin-gallery with 100KB base64 dataUrl/thumbDataUrl)
    const legacyGalleryReply = [
      "Only assistance dogs are allowed inside Alnwick Castle.",
      "",
      "```teyrin-gallery",
      JSON.stringify({
        images: [
          {
            alt: "Alnwick Castle",
            dataUrl: `data:image/jpeg;base64,${"Q".repeat(100_000)}`,
            thumbDataUrl: `data:image/jpeg;base64,${"R".repeat(8_000)}`,
            url: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Alnwick_Castle.jpg",
          },
        ],
        schemaVersion: 1,
        title: "Alnwick Castle",
      }),
      "```",
    ].join("\n");
    runtime.applyCloudSyncConversation({
      archived: false,
      id: "conv_legacy_gallery",
      messages: [
        { content: "Can dogs go to Alnwick castle", role: "user" },
        { content: legacyGalleryReply, role: "assistant" },
      ],
      pinned: false,
      projectId: null,
      title: "Alnwick Castle dogs",
      updatedAt: "2026-12-29T12:01:00.000Z",
    });

    // Export BOTH to Cloud Sync!
    const exported = runtime.exportCloudSyncConversations([]);
    const exportedCode = exported.conversations.find(
      (c) => c.id === "conv_code_data_uri",
    );
    const exportedGallery = exported.conversations.find(
      (c) => c.id === "conv_legacy_gallery",
    );
    assert.ok(exportedCode);
    assert.ok(exportedGallery);

    // Chat A: original code text MUST be 100% byte-for-byte unchanged on export!
    assert.equal(exportedCode.messages[0]?.content, userCodePrompt);
    assert.equal(exportedCode.messages[1]?.content, assistantCodeReply);

    // Chat B: legacy base64 stripped cleanly on export while keeping Wikimedia URL!
    assert.equal(
      exportedGallery.messages[1]?.content.includes("data:image"),
      false,
    );
    assert.ok(
      exportedGallery.messages[1]?.content.includes(
        "https://upload.wikimedia.org/wikipedia/commons/a/a1/Alnwick_Castle.jpg",
      ),
    );

    // Simulate a phone reply arriving back for EACH chat:
    const codePhoneReply = runtime.applyCloudSyncConversation({
      ...exportedCode,
      messages: [
        ...exportedCode.messages,
        { content: "Thanks, can we also inline an SVG?", role: "user" },
      ],
      updatedAt: "2026-12-29T12:05:00.000Z",
    });
    assert.equal(
      codePhoneReply.action,
      "updated",
      "Chat containing user data:image code must update cleanly with ZERO conflict_copy",
    );

    const galleryPhoneReply = runtime.applyCloudSyncConversation({
      ...exportedGallery,
      messages: [
        ...exportedGallery.messages,
        { content: "How far is Bamburgh Beach from there?", role: "user" },
      ],
      updatedAt: "2026-12-29T12:06:00.000Z",
    });
    assert.equal(
      galleryPhoneReply.action,
      "updated",
      "Legacy teyrin-gallery base64 chat must update cleanly with ZERO conflict_copy",
    );

    // Strictly ONE chat for each (ZERO "(sync copy)" duplicates!), and original code 100% intact!
    const allConvs = runtime.getConversations();
    assert.equal(allConvs.length, 2);
    assert.equal(
      allConvs.some((c) => c.title.includes("(sync copy)")),
      false,
    );
    const savedCodeConv = await runtime.getConversation("conv_code_data_uri");
    assert.equal(savedCodeConv.messages[0]?.content, userCodePrompt);
    assert.equal(savedCodeConv.messages[1]?.content, assistantCodeReply);
    assert.equal(
      savedCodeConv.messages[2]?.content,
      "Thanks, can we also inline an SVG?",
    );

    runtime.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Smaller Points #1 & #2 + Broader Everyday & Weather Fast Route: hardened private filter, full venue name verification, weather fast path, beaches, pubs, and rainy-day outings", async () => {
  const baseInput = {
    attachedImagesCount: 0,
    classification: "internal" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    reviewOnly: false,
    scheduledReadOnly: false,
  };

  // Smaller Point #1: ALL sensitive, personal, dating, welfare, support, medical, crisis, and non-venue "open to" prompts MUST be blocked!
  for (const sensitivePrompt of [
    "Is Sarah Jenkins open to dating again",
    "Is John Smith open to offers?",
    "Is the manager open to discussion?",
    "Is the sexual health centre open tomorrow?",
    "Can dogs go to the sexual health centre?",
    "Is the abortion advice service open today?",
    "Are Samaritans open tonight?",
    "What time does Durham prison close?",
    "Is St Oswald's hospice open tomorrow?",
    "Is the women's refuge open today?",
    "Is the homeless shelter open tonight?",
    "Is the walk-in clinic open today?",
    "Is Dr Sarah Jenkins open tomorrow?",
  ]) {
    assert.equal(
      planQuickEverydayPublicPrefetchV1({
        ...baseInput,
        prompt: sensitivePrompt,
      }),
      undefined,
      `Fast prefetch MUST block sensitive/personal prompt: "${sensitivePrompt}"`,
    );
    assert.equal(
      planQuickWeatherFastPathV1({
        ...baseInput,
        prompt: sensitivePrompt,
      }),
      undefined,
      `Weather fast path MUST block sensitive/personal prompt: "${sensitivePrompt}"`,
    );
    assert.equal(
      extractPlaceGallerySubjectV1({ prompt: sensitivePrompt }),
      undefined,
      `Place gallery MUST block sensitive/personal prompt: "${sensitivePrompt}"`,
    );
  }

  // Non-dog prompts NEVER append "nearby dog friendly alternatives":
  for (const nonDogPrompt of [
    "Is Cragside open tomorrow",
    "What time does Tesco Alnwick close",
    "Where to take the kids on Saturday if it rains",
  ]) {
    const plan = planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      prompt: nonDogPrompt,
    });
    assert.ok(plan, `Expected fast route match for "${nonDogPrompt}"`);
    assert.equal(
      plan.queries.some((q) => q.toLowerCase().includes("dog")),
      false,
      `Non-dog prompt "${nonDogPrompt}" must NEVER append dog alternatives: ${JSON.stringify(plan.queries)}`,
    );
  }

  // Smaller Point #2: Full place name (including "castle" vs "garden" vs "beach") MUST match in the SAME result!
  const alnwickCastlePlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Can dogs go to Alnwick castle",
  });
  assert.ok(alnwickCastlePlan);
  assert.deepEqual(alnwickCastlePlan.requiredKeywords, ["alnwick", "castle"]);
  assert.equal(
    hasPrefetchedKeyFactsV1(alnwickCastlePlan, [
      "The Alnwick Garden — Dogs are welcome on short leads in the ornamental garden.",
    ]),
    false,
    "Alnwick Garden results MUST NOT satisfy Alnwick Castle!",
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(alnwickCastlePlan, [
      "The Alnwick Garden — Dogs welcome in the garden.",
      "Bamburgh Castle — Dogs allowed in the grounds.",
    ]),
    false,
    "Split keywords across two unrelated venues MUST NOT satisfy Alnwick Castle!",
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(alnwickCastlePlan, [
      "Alnwick Castle FAQs — Only assistance dogs are allowed inside Alnwick Castle.",
    ]),
    true,
  );

  // Broadened everyday outings: beaches, dog-friendly pubs, rainy-day/family days out:
  const beachPlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Can I take my dog to Bamburgh beach",
  });
  assert.ok(beachPlan);
  assert.equal(beachPlan.placeSubject, "Bamburgh beach");
  assert.deepEqual(beachPlan.requiredKeywords, ["bamburgh", "beach"]);

  const pubsPlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Best dog friendly pubs near Alnwick",
  });
  assert.ok(pubsPlan);
  assert.deepEqual(pubsPlan.requiredKeywords, ["alnwick", "pub"]);
  assert.equal(pubsPlan.queries.length, 1);

  const rainyKidsPlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Where to take the kids on Saturday if it rains",
  });
  assert.ok(rainyKidsPlan);
  assert.equal(rainyKidsPlan.queries.length, 1);
  assert.equal(
    hasPrefetchedKeyFactsV1(rainyKidsPlan, [
      "Best rainy day indoor activities and museums for kids and families",
    ]),
    true,
  );

  // Direct weather fast path planning:
  assert.deepEqual(
    planQuickWeatherFastPathV1({
      ...baseInput,
      prompt: "What's the weather in Alnwick tomorrow",
    }),
    { day: "tomorrow", location: "Alnwick" },
  );
  assert.deepEqual(
    planQuickWeatherFastPathV1({
      ...baseInput,
      prompt: "weather in Consett today",
    }),
    { day: "today", location: "Consett" },
  );
  assert.deepEqual(
    planQuickWeatherFastPathV1({
      ...baseInput,
      prompt: "Will it rain in York tomorrow afternoon?",
    }),
    { day: "tomorrow", location: "York", period: "afternoon" },
  );
  for (const [prompt, day] of [
    ["What's the weather like in York this weekend?", "weekend"],
    ["weather in York on Saturday", "saturday"],
    ["Will it rain in York on Friday afternoon?", "friday"],
  ] as const) {
    const plan = planQuickWeatherFastPathV1({ ...baseInput, prompt });
    assert.equal(plan?.day, day, prompt);
    assert.equal(plan?.location, "York", prompt);
  }
  for (const prompt of [
    "What's the weather in York next weekend?",
    "weather in York Friday or Saturday",
    "What was the weather in York last Friday?",
  ]) {
    assert.equal(
      planQuickWeatherFastPathV1({ ...baseInput, prompt }),
      undefined,
      prompt,
    );
  }
  assert.equal(
    planQuickWeatherFastPathV1({
      ...baseInput,
      prompt: "What's the weather like tomorrow?",
    }),
    undefined,
    "Missing explicit location must fall back to normal loop",
  );
  assert.equal(
    planQuickWeatherFastPathV1({
      ...baseInput,
      prompt: "Can dogs go to Alnwick Castle in the rain tomorrow?",
    }),
    undefined,
    "Multi-part venue + weather prompt must not take pure weather fast path",
  );

  // End-to-end: (1) Direct weather fast path runs ONE Open-Meteo lookup (ZERO web search!) + ONE fast AI call + attaches weather card,
  //             (2) Alnwick Garden mismatch on Alnwick Castle falls back cleanly to normal tool loop!
  const dir = mkdtempSync(join(tmpdir(), "teyrin-weather-and-mismatch-"));
  const originalFetch = globalThis.fetch;
  try {
    let openMeteoCalls = 0;
    let ddgCalls = 0;
    const seenToolCounts: number[] = [];
    const seenSystemTexts: string[] = [];

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("geocoding-api.open-meteo.com")) {
        openMeteoCalls += 1;
        return new Response(
          JSON.stringify({
            results: [
              {
                admin1: "England",
                country: "United Kingdom",
                latitude: 55.4134,
                longitude: -1.7069,
                name: "Alnwick",
              },
            ],
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      if (url.includes("api.open-meteo.com")) {
        openMeteoCalls += 1;
        const hours = Array.from({ length: 48 }, (_, idx) => {
          const day = idx < 24 ? "2026-12-29" : "2026-12-30";
          return `${day}T${String(idx % 24).padStart(2, "0")}:00`;
        });
        return new Response(
          JSON.stringify({
            current: {
              apparent_temperature: 5,
              temperature_2m: 7,
              time: "2026-12-29T12:00",
              weather_code: 2,
              wind_speed_10m: 15,
            },
            daily: {
              precipitation_probability_max: [10, 10],
              temperature_2m_max: [8, 9],
              temperature_2m_min: [3, 4],
              time: ["2026-12-29", "2026-12-30"],
              weather_code: [2, 1],
              wind_speed_10m_max: [16, 14],
            },
            hourly: {
              apparent_temperature: hours.map(() => 5),
              precipitation_probability: hours.map(() => 10),
              temperature_2m: hours.map(() => 7),
              time: hours,
              weather_code: hours.map(() => 2),
              wind_speed_10m: hours.map(() => 14),
            },
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      if (url.includes("en.wikipedia.org")) {
        return makeWikimediaFetchMock()(input, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createDuckDuckGoAdapter: (_fetch, limits) =>
          createDuckDuckGoAdapter(
            withoutExa(async () => {
              ddgCalls += 1;
              // Return ONLY Alnwick Garden results (NOT Alnwick Castle!)
              return new Response(
                `<html><body><div class="result"><a class="result__a" href="https://www.alnwickgarden.com/dogs">The Alnwick Garden Dogs</a><a class="result__snippet">Dogs on short leads are welcome in The Alnwick Garden.</a></div></body></html>`,
                { headers: { "content-type": "text/html" }, status: 200 },
              );
            }),
            limits,
          ),
        createLocalCliAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            seenToolCounts.push(request.tools?.length ?? 0);
            const sysText = request.messages
              .filter((m) => m.role === "system")
              .flatMap((m) =>
                m.content.map((b) => (b.type === "text" ? b.text : "")),
              )
              .join("\n");
            seenSystemTexts.push(sysText);
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            yield {
              content: [
                {
                  text: "Tomorrow in Alnwick looks partly cloudy and mostly dry around 4–9°C.",
                  type: "text" as const,
                },
              ],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 16,
                promptTokens: 80,
                totalTokens: 96,
              },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "agy",
            displayName: "Google Antigravity (Subscription)",
            id: "antigravity-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              {
                contextTokens: 1_000_000,
                id: "antigravity-cli-default",
                isDefault: true,
                label: "Antigravity Default",
                tier: "strong",
              },
              {
                contextTokens: 1_000_000,
                id: "gemini-4-hydrogen-low",
                label: "Gemini 4 Hydrogen (Low)",
                tier: "fast",
              },
            ],
            path: "/usr/bin/agy",
            version: "1.6.4",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        now: () => Date.parse("2026-12-29T15:15:00.000Z"),
      },
    );

    runtime.saveRegionalPreferences({ regionCountry: "GB" });

    // 1. Direct weather fast path: ZERO web searches, Open-Meteo lookup, ONE fast AI call with tools omitted, weather card attached, exact "Tomorrow is ..." date grounding injected!
    const weatherConv = runtime.reserveAttachmentConversation();
    let weatherReply = "";
    for await (const event of runtime.streamChat({
      conversationId: weatherConv,
      prompt: "What's the weather in Alnwick tomorrow",
      routeId: "antigravity-cli",
    })) {
      if (
        event.type === "chat.completed" &&
        typeof event.content === "string"
      ) {
        weatherReply = event.content;
      }
    }
    assert.equal(
      ddgCalls,
      0,
      "Direct weather fast path must do ZERO web searches",
    );
    assert.equal(
      openMeteoCalls,
      2,
      "Expected 1 geocoding + 1 forecast Open-Meteo call",
    );
    assert.equal(
      seenToolCounts[0],
      0,
      "Direct weather fast path must omit tools on the single fast AI call",
    );
    assert.ok(
      weatherReply.includes("```teyrin-weather"),
      "Validated weather card must be attached",
    );
    assert.match(
      seenSystemTexts[0] ?? "",
      /Today is Tuesday 29 December 2026\. Tomorrow is Wednesday 30 December 2026\./u,
      "System prompt must include explicit Today/Tomorrow date grounding",
    );

    // 2. Alnwick Garden result for "Can dogs go to Alnwick castle" must NOT satisfy fast route -> falls back to normal tool loop with tools offered!
    const mismatchConv = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: mismatchConv,
      prompt: "Can dogs go to Alnwick castle",
      routeId: "antigravity-cli",
    })) {
      void event;
    }
    assert.ok(ddgCalls >= 1);
    assert.ok(
      (seenToolCounts[1] ?? 0) > 0,
      "Alnwick Garden mismatch must fall back cleanly to normal tool loop with tools offered",
    );

    runtime.close();
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Finding 6 (Desktop caller side): sets reasoningEffort 'low' on quick everyday Ollama Qwen 3/3.5 turns and preserves thinking on coding/debugging/research turns", () => {
  const baseReq: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req_ollama_qwen3",
    messages: [
      {
        content: [{ text: "Can dogs go to Alnwick castle", type: "text" }],
        id: "m_1",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "qwen3.5:9b",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      minContextTokens: 100,
    },
    role: "reasoner",
    taskId: "task_ollama_qwen3",
  };

  // 1. Quick everyday turn (tool-free fast prefetch OR simple everyday Q&A) on Ollama qwen3.5:9b -> reasoningEffort: "low"
  const quickEveryday = applyQuickEverydayOllamaReasoningEffortV1(baseReq, {
    isDeepOrCodingTurn: false,
    isOllamaProvider: true,
    isQuickEverydayTurn: true,
  });
  assert.equal(quickEveryday.reasoningEffort, "low");

  // 2. Coding / debugging / deep-research turn on Ollama qwen3.5:9b -> NEVER forces "low" (even strips inherited "low" so thinking stays ON!)
  const codingTurn = applyQuickEverydayOllamaReasoningEffortV1(
    { ...baseReq, reasoningEffort: "low" },
    {
      isDeepOrCodingTurn: true,
      isOllamaProvider: true,
      isQuickEverydayTurn: false,
    },
  );
  assert.equal(codingTurn.reasoningEffort, undefined);

  const thoroughCodingTurn = applyQuickEverydayOllamaReasoningEffortV1(
    { ...baseReq, reasoningEffort: "high" },
    {
      isDeepOrCodingTurn: true,
      isOllamaProvider: true,
      isQuickEverydayTurn: false,
    },
  );
  assert.equal(thoroughCodingTurn.reasoningEffort, "high");

  // 3. Non-Ollama or non-Qwen3 models are left untouched:
  const nonQwen = applyQuickEverydayOllamaReasoningEffortV1(
    { ...baseReq, model: "llama3.1:8b" },
    {
      isDeepOrCodingTurn: false,
      isOllamaProvider: true,
      isQuickEverydayTurn: true,
    },
  );
  assert.equal(nonQwen.reasoningEffort, undefined);

  const cloudQwen = applyQuickEverydayOllamaReasoningEffortV1(baseReq, {
    isDeepOrCodingTurn: false,
    isOllamaProvider: false,
    isQuickEverydayTurn: true,
  });
  assert.equal(cloudQwen.reasoningEffort, undefined);
});

test("the plan's free model thinks lightly on everyday questions only", () => {
  const request: ModelRequest = {
    contractVersion: MODEL_CONTRACT_VERSION,
    id: "req_free_plan",
    messages: [
      {
        content: [{ text: "What is there to do in Hexham", type: "text" }],
        id: "m1",
        role: "user",
        sourceTrust: "user",
      },
    ],
    model: "nemotron-3.5-lightning-free",
    requirements: {
      dataClassifications: ["internal"],
      effectiveDataClassification: "internal",
      minContextTokens: 100,
    },
    role: "reasoner",
    taskId: "task_free_plan",
  };
  const effort = (
    isQuickEverydayTurn: boolean,
    change: Partial<ModelRequest> = {},
    providerId = "teyrin",
  ) =>
    applyQuickEverydayFreePlanReasoningEffortV1(
      { ...request, ...change },
      { isQuickEverydayTurn, providerId },
    ).reasoningEffort;
  assert.equal(effort(true), "low");
  assert.equal(effort(false), undefined);
  assert.equal(effort(true, { reasoningEffort: "high" }), "high");
  assert.equal(effort(true, { model: "deepseek-v4.1-flash" }), undefined);
  assert.equal(effort(true, {}, "openrouter"), undefined);
});

test("Finding 6 end-to-end: FounderDesktopRuntime sends reasoningEffort 'low' on quick everyday Ollama qwen3.5:9b turns (tool-free fast prefetch + everyday Q&A) and leaves coding/debugging turns unthrottled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-finding6-ollama-e2e-"));
  const originalFetch = globalThis.fetch;
  try {
    const capturedRequests: {
      readonly model: string;
      readonly reasoningEffort: ModelRequest["reasoningEffort"];
      readonly toolCount: number;
    }[] = [];

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("en.wikipedia.org")) {
        return makeWikimediaFetchMock()(input, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            capturedRequests.push({
              model: request.model,
              reasoningEffort: request.reasoningEffort,
              toolCount: request.tools?.length ?? 0,
            });
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            yield {
              content: [{ text: "Clear local answer.", type: "text" as const }],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: { completionTokens: 8, promptTokens: 40, totalTokens: 48 },
            };
          },
        }),
        createDuckDuckGoAdapter: (_fetch, limits) =>
          createDuckDuckGoAdapter(
            withoutExa(async () => {
              return new Response(
                `<html><body><div class="result"><a class="result__a" href="https://www.alnwickcastle.com/faqs">Alnwick Castle FAQs</a><a class="result__snippet">Only assistance dogs are allowed inside Alnwick Castle.</a></div></body></html>`,
                { headers: { "content-type": "text/html" }, status: 200 },
              );
            }),
            limits,
          ),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [
          {
            capabilities: ["tools"],
            contextLength: 32_768,
            digest: "sha256:qwen35test",
            modifiedAt: "2026-12-29T10:00:00.000Z",
            name: "qwen3.5:9b",
            parameterSize: "9B",
            sizeBytes: 6_000_000_000,
          },
        ],
        encryption: testEncryption,
        probeOllamaModelCapabilities: async () => ({
          capabilities: ["tools"],
          contextLength: 32_768,
          hasToolsTemplate: true,
          parameterSize: "9B",
          supportsNativeTools: true,
        }),
      },
    );
    runtime.setAutomaticMemoryPreference("off");

    // 1. Tool-free fast prefetch everyday turn -> reasoningEffort === "low" AND 0 tools!
    const conv1 = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: conv1,
      modelId: "qwen3.5:9b",
      prompt: "Can dogs go to Alnwick castle",
      routeId: "ollama",
    })) {
      void event;
    }
    assert.equal(capturedRequests[0]?.model, "qwen3.5:9b");
    assert.equal(capturedRequests[0]?.toolCount, 0);
    assert.equal(capturedRequests[0]?.reasoningEffort, "low");

    // 2. Simple non-coding everyday Q&A turn -> reasoningEffort === "low"!
    const conv2 = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: conv2,
      modelId: "qwen3.5:9b",
      prompt: "What is the best way to clean a cast iron pan?",
      routeId: "ollama",
    })) {
      void event;
    }
    assert.equal(capturedRequests[1]?.model, "qwen3.5:9b");
    assert.equal(capturedRequests[1]?.reasoningEffort, "low");

    // 3. Coding / debugging turn -> reasoningEffort MUST NOT be "low"!
    const conv3 = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: conv3,
      modelId: "qwen3.5:9b",
      prompt:
        "Debug this TypeScript async race condition and explain how to fix the mutex deadlock.",
      routeId: "ollama",
    })) {
      void event;
    }
    assert.equal(capturedRequests[2]?.model, "qwen3.5:9b");
    assert.notEqual(
      capturedRequests[2]?.reasoningEffort,
      "low",
      "Coding/debugging turn on Ollama qwen3.5:9b must preserve thinking",
    );

    runtime.close();
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Wave 6 Finding 1 + Smaller Point #3: non-weather forecasts/temperatures and possessive personal names are rejected from fast routes", () => {
  const baseInput = {
    attachedImagesCount: 0,
    classification: "internal" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    reviewOnly: false,
    scheduledReadOnly: false,
  };

  // Finding 1: Non-weather forecasts and temperatures MUST return undefined from planQuickWeatherFastPathV1
  for (const nonWeatherPrompt of [
    "Best temperature for bread",
    "Ideal temperature for baking sourdough bread",
    "Oven temperature for roast chicken",
    "Safe fridge temperature",
    "Normal CPU temperature for gaming",
    "Normal baby body temperature",
    "Election forecast for Scotland",
    "Sales forecast for Consett",
    "Traffic forecast for Leeds",
    "Profit forecast for Tesco",
    "Revenue forecast for next quarter",
    "Mortgage interest rate forecast for UK",
    "What's the weather like in Spain in June",
  ]) {
    assert.equal(
      planQuickWeatherFastPathV1({ ...baseInput, prompt: nonWeatherPrompt }),
      undefined,
      `Non-weather prompt MUST NOT match weather fast path: "${nonWeatherPrompt}"`,
    );
  }

  // Genuine weather prompts STILL match!
  assert.deepEqual(
    planQuickWeatherFastPathV1({
      ...baseInput,
      prompt: "What's the weather in Newcastle tomorrow",
    }),
    { day: "tomorrow", location: "Newcastle" },
  );
  assert.deepEqual(
    planQuickWeatherFastPathV1({
      ...baseInput,
      prompt: "What's the weather in Cornwall tomorrow",
    }),
    { day: "tomorrow", location: "Cornwall" },
  );
  assert.deepEqual(
    planQuickWeatherFastPathV1({
      ...baseInput,
      prompt: "Weather in Durham",
    }),
    { day: "today", location: "Durham" },
  );

  // Smaller Point #3: Possessive personal names MUST be blocked from BOTH fast planners unless paired with an explicit public venue noun!
  for (const possessivePersonalPrompt of [
    "Can I bring my dog to Tom Baxter's",
    "Can I take my dog to Sarah's",
    "Is Tom Baxter's open tomorrow",
    "What's the weather at Sarah's tomorrow",
    "Thinking of Tom Baxter's tomorrow. Is it any good in bad weather and with dog",
  ]) {
    assert.equal(
      isPossessivePersonalNameWithoutPublicVenueV1(possessivePersonalPrompt),
      true,
      `Expected possessive blocker for: "${possessivePersonalPrompt}"`,
    );
    assert.equal(
      planQuickEverydayPublicPrefetchV1({
        ...baseInput,
        prompt: possessivePersonalPrompt,
      }),
      undefined,
      `Public prefetch MUST block possessive personal name: "${possessivePersonalPrompt}"`,
    );
    assert.equal(
      planQuickWeatherFastPathV1({
        ...baseInput,
        prompt: possessivePersonalPrompt,
      }),
      undefined,
      `Weather fast path MUST block possessive personal name: "${possessivePersonalPrompt}"`,
    );
  }

  // Possessive name paired with explicit public venue noun IS allowed!
  assert.equal(
    isPossessivePersonalNameWithoutPublicVenueV1(
      "Can I bring my dog to Tom Baxter's pub",
    ),
    false,
  );
  const pubPlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Can I bring my dog to Tom Baxter's pub",
  });
  assert.ok(pubPlan, "Explicit public venue noun 'pub' should be allowed");
  assert.equal(pubPlan.factKind, "dogs");
});

test("Wave 6 Finding 4 + Benchmark Note #1: strict whole-word, topic-appropriate, non-stale fact validation across all 7 benchmark rows plus Cragside 24-26 Dec snippet and top-of-context date anchoring", async () => {
  const baseInput = {
    attachedImagesCount: 0,
    classification: "internal" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    reviewOnly: false,
    scheduledReadOnly: false,
  };
  const nowMs = Date.parse("2026-12-29T15:00:00.000Z");

  const cragsidePlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Is Cragside open tomorrow",
  });
  assert.ok(cragsidePlan);
  assert.equal(cragsidePlan.factKind, "hours");
  assert.equal(cragsidePlan.requestedDay, "tomorrow");

  const castleDogsPlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Can dogs go to Alnwick castle",
  });
  assert.ok(castleDogsPlan);
  assert.equal(castleDogsPlan.factKind, "dogs");

  // All 7 benchmark table rows from CHAT_BENCHMARK_2026-12-29.md:
  const benchmarkRows: readonly {
    readonly expected: boolean;
    readonly plan: NonNullable<typeof cragsidePlan>;
    readonly snippet: string;
  }[] = [
    {
      expected: false,
      plan: cragsidePlan,
      snippet: "Cragside is a family favourite.",
    },
    {
      expected: false,
      plan: cragsidePlan,
      snippet: "Cragside opening times for the summer 2023 season.",
    },
    {
      expected: false,
      plan: cragsidePlan,
      snippet: "Cragside is in Northumberland.",
    },
    {
      expected: false,
      plan: castleDogsPlan,
      snippet: "Alnwick Castle grounds and gardens on film.",
    },
    {
      expected: false,
      plan: castleDogsPlan,
      snippet: "Alnwick Castle photography guide.",
    },
    {
      expected: true,
      plan: castleDogsPlan,
      snippet: "Alnwick Castle does not admit pet dogs.",
    },
    {
      expected: false,
      plan: castleDogsPlan,
      snippet: "Alnwick Garden allows dogs.",
    },
  ];
  for (const row of benchmarkRows) {
    assert.equal(
      hasPrefetchedKeyFactsV1(row.plan, [row.snippet], {
        nowMs,
        timeZone: "Europe/London",
      }),
      row.expected,
      `Benchmark row mismatch for "${row.snippet}"`,
    );
  }

  // URL-only keywords MUST NOT satisfy evidence check (URLs are locators only!):
  assert.equal(
    hasPrefetchedKeyFactsV1(
      cragsidePlan,
      ["Cragside Visitor Info https://example.org/open-daily-10am-4pm"],
      { nowMs, timeZone: "Europe/London" },
    ),
    false,
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(
      castleDogsPlan,
      ["Alnwick Castle Info https://example.org/dogs-allowed-on-lead"],
      { nowMs, timeZone: "Europe/London" },
    ),
    false,
  );

  // Saved Cragside National Trust snippet (closures ONLY 24–26 Dec, events from 30 Dec, NO hours for 30 Dec):
  // MUST return false so tools stay OPEN for 1 targeted lookup and Cragside is NOT assumed closed on 30 Dec!
  const cragsideNtWeakSnippet =
    "Cragside | National Trust — Closed 24, 25 and 26 December. Festive events run from 30 December. Check the website before travelling.";
  assert.equal(
    hasPrefetchedKeyFactsV1(cragsidePlan, [cragsideNtWeakSnippet], {
      nowMs,
      timeZone: "Europe/London",
    }),
    false,
    "Closures on 24–26 Dec without 30 Dec hours MUST keep tools open",
  );

  // Explicit hours or closure covering 30 Dec DOES pass:
  assert.equal(
    hasPrefetchedKeyFactsV1(
      cragsidePlan,
      [
        "Cragside | National Trust — Grounds open daily 10am to 4pm (closed 24–26 December).",
      ],
      { nowMs, timeZone: "Europe/London" },
    ),
    true,
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(
      cragsidePlan,
      ["Cragside | National Trust — Closed 30 December due to high winds."],
      { nowMs, timeZone: "Europe/London" },
    ),
    true,
  );

  // Top-of-context date grounding & key-line anchoring check:
  const formatted = formatPrefetchedPublicWebContextMessage(
    [
      {
        query: "Cragside opening times",
        results: [
          {
            snippet: "Cragside is in Northumberland.",
            sourceId: "web.1",
            title: "Visit Northumberland",
            url: "https://visitnorthumberland.com/cragside",
          },
          {
            snippet: "Grounds open daily 10am to 4pm (closed 24–26 December).",
            sourceId: "web.2",
            title: "Cragside | National Trust",
            url: "https://www.nationaltrust.org.uk/visit/north-east/cragside",
          },
        ],
      },
    ],
    {
      nowMs,
      plan: cragsidePlan,
      timeZone: "Europe/London",
    },
  );
  const firstLine = formatted.split("\n")[0] ?? "";
  assert.match(
    firstLine,
    /^Today: Tuesday 29 December 2026\. Tomorrow: Wednesday 30 December 2026\./u,
  );
  assert.ok(
    formatted.indexOf("Key matching evidence:") > 0 &&
      formatted.indexOf("Grounds open daily 10am to 4pm") <
        formatted.indexOf("Visit Northumberland"),
    "Top venue-matched opening-hours line must appear BEFORE secondary results",
  );
  assert.ok(
    formatted.includes(
      "closures on 24–26 December do NOT mean it is closed on 30 December",
    ),
  );

  // End-to-end: Saved Cragside National Trust snippet (24–26 Dec closure, no 30 Dec hours)
  // keeps tools OPEN on local Ollama qwen3.5:9b and anchors exact dates + closure warning at top!
  const dir = mkdtempSync(join(tmpdir(), "teyrin-cragside-weak-e2e-"));
  try {
    const seenToolCounts: number[] = [];
    const seenContextTexts: string[] = [];
    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            seenToolCounts.push(request.tools?.length ?? 0);
            seenContextTexts.push(
              request.messages
                .flatMap((m) =>
                  m.content.map((b) => (b.type === "text" ? b.text : "")),
                )
                .join("\n"),
            );
            yield {
              model: request.model,
              occurredAt: new Date(nowMs).toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            yield {
              content: [
                {
                  text: "National Trust lists closures on 24–26 December and events from 30 December, but does not state exact opening hours for 30 December in this snippet.",
                  type: "text" as const,
                },
              ],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date(nowMs).toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 28,
                promptTokens: 120,
                totalTokens: 148,
              },
            };
          },
        }),
        createDuckDuckGoAdapter: (_fetch, limits) =>
          createDuckDuckGoAdapter(
            withoutExa(async () => {
              return new Response(
                `<html><body><div class="result"><a class="result__a" href="https://www.nationaltrust.org.uk/visit/north-east/cragside">Cragside | National Trust</a><a class="result__snippet">${cragsideNtWeakSnippet}</a></div></body></html>`,
                { headers: { "content-type": "text/html" }, status: 200 },
              );
            }),
            limits,
          ),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [
          {
            capabilities: ["tools"],
            contextLength: 32_768,
            digest: "sha256:qwen35cragside",
            modifiedAt: "2026-12-29T10:00:00.000Z",
            name: "qwen3.5:9b",
            parameterSize: "9B",
            sizeBytes: 6_000_000_000,
          },
        ],
        encryption: testEncryption,
        now: () => nowMs,
        probeOllamaModelCapabilities: async () => ({
          capabilities: ["tools"],
          contextLength: 32_768,
          hasToolsTemplate: true,
          parameterSize: "9B",
          supportsNativeTools: true,
        }),
      },
    );
    runtime.setAutomaticMemoryPreference("off");

    const conv = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: conv,
      modelId: "qwen3.5:9b",
      prompt: "Is Cragside open tomorrow",
      routeId: "ollama",
    })) {
      void event;
    }
    assert.ok(
      (seenToolCounts[0] ?? 0) > 0,
      "Weak Cragside 24–26 Dec snippet MUST keep tools open for targeted official-source lookup",
    );
    assert.ok(
      (seenContextTexts[0] ?? "").includes(
        "closures on 24–26 December do NOT mean it is closed on 30 December",
      ),
      "Context must anchor exact dates and explicit 24–26 Dec non-closure rule",
    );
    runtime.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Wave 6 Benchmark Note #2: combined Gibside weather + venue policy prefetch runs weather and policy concurrently with zero personal names, captures Weather Card, and avoids redundant full search on 'What if it's absolutely pouring?'", async () => {
  const baseInput = {
    attachedImagesCount: 0,
    classification: "internal" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    reviewOnly: false,
    scheduledReadOnly: false,
  };

  for (const prompt of [
    "Thinking of gibside tomorrow. Is it any good in shit weather and with dog",
    "Is Gibside good in bad weather with a dog tomorrow?",
  ]) {
    const plan = planQuickEverydayPublicPrefetchV1({ ...baseInput, prompt });
    assert.ok(plan, `Expected combined weather+venue plan for: "${prompt}"`);
    assert.equal(plan.factKind, "weather_outing");
    assert.equal(plan.weatherLookup?.day, "tomorrow");
    assert.equal(plan.weatherLookup?.location.toLowerCase(), "gibside");
    assert.equal(plan.queries.length, 2);
    for (const q of plan.queries) {
      assert.equal(
        /shit/iu.test(q),
        false,
        `Profanity must never enter external query: ${q}`,
      );
      assert.match(q, /gibside/iu);
    }
  }

  // Follow-up detector recognizes pouring follow-up right after a Gibside weather turn!
  assert.equal(
    isWeatherThresholdFollowUpV1("What if it's absolutely pouring?", [
      {
        content:
          "Thinking of gibside tomorrow. Is it any good in shit weather and with dog",
        role: "user",
      },
      {
        content:
          "Gibside is fine in light drizzle with a dog on a short lead, best window 10am–1pm.\n```teyrin-weather\n{}\n```",
        role: "assistant",
      },
    ]),
    true,
  );
  assert.equal(
    isWeatherThresholdFollowUpV1("What if it pours?", [
      {
        content: "Is Gibside good in bad weather with a dog tomorrow?",
        role: "user",
      },
      {
        content:
          "Tomorrow at Gibside looks like light drizzle (30% rain chance, 6°C).",
        role: "assistant",
      },
    ]),
    true,
  );

  // End-to-end: Gibside turn runs Open-Meteo weather + DDG policy searches concurrently
  // with ZERO personal names from memory, attaches Weather Forecast Card, answers in 1 AI call,
  // and follow-up "What if it's absolutely pouring?" runs ZERO fresh web searches!
  const dir = mkdtempSync(join(tmpdir(), "teyrin-gibside-concurrent-e2e-"));
  const originalFetch = globalThis.fetch;
  try {
    const nowMs = Date.parse("2026-12-29T15:15:00.000Z");
    const recordedDdgQueries: string[] = [];
    let openMeteoGeoCalls = 0;
    let openMeteoForecastCalls = 0;
    const seenToolCounts: number[] = [];
    const seenUserContextTexts: string[] = [];

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("geocoding-api.open-meteo.com")) {
        openMeteoGeoCalls += 1;
        const geoName = new URL(url).searchParams.get("name") ?? "Gibside";
        return new Response(
          JSON.stringify({
            results: [
              {
                admin1: "England",
                country: "United Kingdom",
                country_code: "GB",
                feature_code: "PPL",
                latitude: 54.9228,
                longitude: -1.7486,
                name: geoName,
                population: 500,
              },
            ],
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      if (url.includes("api.open-meteo.com")) {
        openMeteoForecastCalls += 1;
        const hours = Array.from({ length: 48 }, (_, idx) => {
          const day = idx < 24 ? "2026-12-29" : "2026-12-30";
          return `${day}T${String(idx % 24).padStart(2, "0")}:00`;
        });
        return new Response(
          JSON.stringify({
            current: {
              apparent_temperature: 4,
              temperature_2m: 6,
              time: "2026-12-29T15:00",
              weather_code: 51,
              wind_speed_10m: 16,
            },
            daily: {
              precipitation_probability_max: [40, 35],
              temperature_2m_max: [7, 8],
              temperature_2m_min: [3, 4],
              time: ["2026-12-29", "2026-12-30"],
              weather_code: [51, 51],
              wind_speed_10m_max: [18, 22],
            },
            hourly: {
              apparent_temperature: hours.map(() => 4),
              precipitation_probability: hours.map((_, idx) =>
                idx >= 33 && idx <= 36 ? 20 : 45,
              ),
              temperature_2m: hours.map(() => 7),
              time: hours,
              weather_code: hours.map(() => 51),
              wind_speed_10m: hours.map(() => 18),
            },
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      if (url.includes("en.wikipedia.org")) {
        return makeWikimediaFetchMock()(input, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createDuckDuckGoAdapter: (_fetch, limits) =>
          createDuckDuckGoAdapter(
            withoutExa(async (input) => {
              const rawUrl = String(input);
              const q = new URL(rawUrl).searchParams.get("q") ?? rawUrl;
              recordedDdgQueries.push(q);
              return new Response(
                `<html><body><div class="result"><a class="result__a" href="https://www.nationaltrust.org.uk/visit/north-east/gibside">Gibside | National Trust</a><a class="result__snippet">Dogs are welcome on short leads across Gibside woodland trails and outdoor stables cafe seating; limited indoor shelter in the Stables cafe.</a></div></body></html>`,
                { headers: { "content-type": "text/html" }, status: 200 },
              );
            }),
            limits,
          ),
        createLocalCliAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            seenToolCounts.push(request.tools?.length ?? 0);
            seenUserContextTexts.push(
              request.messages
                .flatMap((m) =>
                  m.content.map((b) => (b.type === "text" ? b.text : "")),
                )
                .join("\n"),
            );
            const isFollowUp = seenToolCounts.length > 1;
            yield {
              model: request.model,
              occurredAt: new Date(nowMs).toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            yield {
              content: [
                {
                  text: isFollowUp
                    ? "If it is pouring heavily at Gibside tomorrow, skip the exposed trails and switch to a dog-friendly covered cafe or pub near Consett."
                    : "Gibside works fine tomorrow in light drizzle with a dog on a short lead (best window 9am–12pm); if rain turns sustained, shelter is limited so switch to a dog-friendly indoor pub nearby.",
                  type: "text" as const,
                },
              ],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date(nowMs).toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 32,
                promptTokens: 150,
                totalTokens: 182,
              },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "agy",
            displayName: "Google Antigravity (Subscription)",
            id: "antigravity-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              {
                contextTokens: 1_000_000,
                id: "antigravity-cli-default",
                isDefault: true,
                label: "Antigravity Default",
                tier: "strong",
              },
              {
                contextTokens: 1_000_000,
                id: "gemini-4-hydrogen-low",
                label: "Gemini 4 Hydrogen (Low)",
                tier: "fast",
              },
            ],
            path: "/usr/bin/agy",
            version: "1.6.4",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        now: () => nowMs,
      },
    );

    runtime.saveRegionalPreferences({ regionCountry: "GB" });

    // Seed private household names in memory to prove ZERO personal names leak into external queries!
    runtime.remember({
      category: "fact",
      text: "My dog is called Barnaby and my children are Poppy and Theo.",
    });

    const conv = runtime.reserveAttachmentConversation();
    let reply1 = "";
    for await (const event of runtime.streamChat({
      conversationId: conv,
      prompt:
        "Thinking of gibside tomorrow. Is it any good in shit weather and with dog",
      routeId: "antigravity-cli",
    })) {
      if (
        event.type === "chat.completed" &&
        typeof event.content === "string"
      ) {
        reply1 = event.content;
      }
    }

    assert.equal(openMeteoGeoCalls, 1);
    assert.equal(openMeteoForecastCalls, 1);
    assert.equal(recordedDdgQueries.length, 2);
    for (const q of recordedDdgQueries) {
      assert.equal(/barnaby|poppy|theo|shit/iu.test(q), false);
    }
    assert.equal(
      seenToolCounts[0],
      0,
      "Combined weather+policy prefetch answers in 1 fast call",
    );
    assert.ok(
      reply1.includes("```teyrin-weather"),
      "Validated Weather Forecast Card must be attached on combined Gibside turn",
    );
    assert.ok(
      (seenUserContextTexts[0] ?? "").includes(
        "distinguishing light drizzle from sustained rain",
      ),
    );

    // Turn 2 follow-up: "What if it's absolutely pouring?" -> ZERO fresh web searches!
    const ddgCountBeforeFollowUp = recordedDdgQueries.length;
    for await (const event of runtime.streamChat({
      conversationId: conv,
      prompt: "What if it's absolutely pouring?",
      routeId: "antigravity-cli",
    })) {
      void event;
    }
    assert.equal(
      recordedDdgQueries.length,
      ddgCountBeforeFollowUp,
      "Pouring follow-up must keep established venue/day without forcing another full web search",
    );
    assert.equal(seenToolCounts[1], 0);

    runtime.close();
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Wave 6 Finding 3 (Desktop caller side): forwards thinkingStallTimeoutMs: 0 on local Ollama coding and thorough turns, while leaving quick everyday turns un-disabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teyrin-finding3-stall-e2e-"));
  try {
    const capturedCalls: {
      readonly model: string;
      readonly reasoningEffort: ModelRequest["reasoningEffort"];
      readonly thinkingStallTimeoutMs: number | undefined;
    }[] = [];

    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createBoundedProviderAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request, _creds, streamOptions) {
            const stallOpt = (
              streamOptions as
                { readonly thinkingStallTimeoutMs?: number } | undefined
            )?.thinkingStallTimeoutMs;
            capturedCalls.push({
              model: request.model,
              reasoningEffort: request.reasoningEffort,
              thinkingStallTimeoutMs: stallOpt,
            });
            yield {
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            yield {
              content: [{ text: "Detailed answer.", type: "text" as const }],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date().toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 12,
                promptTokens: 48,
                totalTokens: 60,
              },
            };
          },
        }),
        detectLocalClis: async () => [],
        discoverOllamaModels: async () => [
          {
            capabilities: ["tools"],
            contextLength: 32_768,
            digest: "sha256:qwen35stall",
            modifiedAt: "2026-12-29T10:00:00.000Z",
            name: "qwen3.5:9b",
            parameterSize: "9B",
            sizeBytes: 6_000_000_000,
          },
          {
            capabilities: ["tools"],
            contextLength: 32_768,
            digest: "sha256:deepseekr1stall",
            modifiedAt: "2026-12-29T10:00:00.000Z",
            name: "deepseek-r1:8b",
            parameterSize: "8B",
            sizeBytes: 5_000_000_000,
          },
        ],
        encryption: testEncryption,
        probeOllamaModelCapabilities: async () => ({
          capabilities: ["tools"],
          contextLength: 32_768,
          hasToolsTemplate: true,
          parameterSize: "9B",
          supportsNativeTools: true,
        }),
      },
    );
    runtime.setAutomaticMemoryPreference("off");

    // 1. Coding turn on local Ollama qwen3.5:9b -> thinkingStallTimeoutMs === 0!
    const conv1 = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: conv1,
      modelId: "qwen3.5:9b",
      prompt: "Why is this Python loop slow?",
      routeId: "ollama",
    })) {
      void event;
    }
    assert.equal(capturedCalls[0]?.model, "qwen3.5:9b");
    assert.equal(
      capturedCalls[0]?.thinkingStallTimeoutMs,
      0,
      "Coding turn on Ollama qwen3.5:9b must forward thinkingStallTimeoutMs: 0",
    );
    assert.notEqual(capturedCalls[0]?.reasoningEffort, "low");

    // 2. Thorough turn on local Ollama qwen3.5:9b -> thinkingStallTimeoutMs === 0!
    const conv2 = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: conv2,
      modelId: "qwen3.5:9b",
      pace: "thorough",
      prompt: "What is the best way to season a cast iron skillet?",
      routeId: "ollama",
    })) {
      void event;
    }
    assert.equal(capturedCalls[1]?.model, "qwen3.5:9b");
    assert.equal(
      capturedCalls[1]?.thinkingStallTimeoutMs,
      0,
      "Thorough turn on Ollama must forward thinkingStallTimeoutMs: 0",
    );

    // 3. Quick everyday turn on Ollama where thinking is enabled -> thinkingStallTimeoutMs MUST NOT be 0!
    const conv3 = runtime.reserveAttachmentConversation();
    for await (const event of runtime.streamChat({
      conversationId: conv3,
      modelId: "deepseek-r1:8b",
      pace: "quick",
      prompt: "What is the best way to clean a cast iron pan?",
      routeId: "ollama",
    })) {
      void event;
    }
    assert.equal(capturedCalls[2]?.model, "deepseek-r1:8b");
    assert.notEqual(
      capturedCalls[2]?.thinkingStallTimeoutMs,
      0,
      "Quick everyday turn must keep the thinking-stall rescue enabled (!== 0)",
    );

    runtime.close();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Wave 7 Tasks 1, 2, 4 & 5: ZERO external fetch calls (inspecting URL params AND POST form/JSON bodies) for personal names, life events, laundry/code/past weather; apostrophe brands & St landmarks work; Gibside real empty Open-Meteo falls back to Rowlands Gill; strict follow-up & clause-scoped 7-case evidence probe + degraded Wikipedia fallback + [[source:ID]] stripping", async () => {
  const baseInput = {
    attachedImagesCount: 0,
    classification: "internal" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    reviewOnly: false,
    scheduledReadOnly: false,
  };

  // 1. Positive public-destination gate unit assertions:
  for (const blockedCandidate of [
    "Tom Baxter",
    "Sarah Jenkins",
    "Sarah York",
    "leaving my husband",
    "quitting my job",
    "my marriage",
    "cremation",
    "my house",
    "Tom's house",
    "London yesterday",
  ]) {
    assert.equal(
      isConfirmedPublicDestinationV1(blockedCandidate),
      false,
      `Candidate "${blockedCandidate}" MUST NOT pass isConfirmedPublicDestinationV1`,
    );
  }
  for (const validPublicCandidate of [
    "Gibside",
    "Cragside",
    "Alnwick Castle",
    "Sainsbury's Alnwick",
    "McDonald's Alnwick",
    "Morrison's in Alnwick",
    "St Mary's Lighthouse",
    "St Ives",
    "Chatsworth House",
    "Belsay House",
  ]) {
    assert.equal(
      isConfirmedPublicDestinationV1(validPublicCandidate),
      true,
      `Public destination "${validPublicCandidate}" MUST pass isConfirmedPublicDestinationV1`,
    );
  }

  // 2. Smaller Point #1: Apostrophe retail/hospitality brands & St/Saint landmarks take the quick public route!
  for (const [shopOrSaintPrompt, expectedKind] of [
    ["What time does Sainsbury's Alnwick close", "hours"],
    ["Is McDonald's Alnwick open", "hours"],
    ["Morrison's in Alnwick opening times", "hours"],
    ["Can dogs go to St Mary's Lighthouse", "dogs"],
    ["Is Chatsworth House open tomorrow", "hours"],
  ] as const) {
    const plan = planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      prompt: shopOrSaintPrompt,
    });
    assert.ok(
      plan,
      `Expected quick public route for "${shopOrSaintPrompt}", got undefined`,
    );
    assert.equal(plan.factKind, expectedKind);
  }

  // 3. Task 4: Strict weather threshold follow-up detector!
  const gibsideSuccessHistory = [
    {
      content:
        "Thinking of gibside tomorrow. Is it any good in shit weather and with dog",
      role: "user",
    },
    {
      content:
        "Gibside works in light drizzle (6°C, 30% rain chance, best window 10am–1pm).\n```teyrin-weather\n{}\n```",
      role: "assistant",
    },
  ];
  const gibsideFailedForecastHistory = [
    {
      content:
        "Thinking of gibside tomorrow. Is it any good in shit weather and with dog",
      role: "user",
    },
    {
      content:
        "I couldn't get a live weather forecast for Gibside tomorrow, though dogs on short leads are welcome on the woodland trails.",
      role: "assistant",
    },
  ];
  assert.equal(
    isWeatherThresholdFollowUpV1(
      "What if it pours at Beamish instead?",
      gibsideSuccessHistory,
    ),
    false,
    "Switching venue ('at Beamish instead') must NOT reuse prior venue",
  );
  assert.equal(
    isWeatherThresholdFollowUpV1(
      "What if it pours next Friday?",
      gibsideSuccessHistory,
    ),
    false,
    "Changing day ('next Friday') must NOT reuse prior day",
  );
  assert.equal(
    isWeatherThresholdFollowUpV1(
      "What if it pours?",
      gibsideFailedForecastHistory,
    ),
    false,
    "Failed prior forecast must NOT suppress tools on follow-up",
  );
  assert.equal(
    isWeatherThresholdFollowUpV1(
      "What if it's absolutely pouring?",
      gibsideSuccessHistory,
    ),
    true,
    "Unchanged pouring threshold follow-up after successful forecast stays fast",
  );

  // 4. Task 5: Codex runnable 7-case clause-scoped evidence probe (Wed 30 Dec 2026)!
  const probeNowMs = Date.parse("2026-12-29T15:00:00Z");
  const codexSevenCases: readonly [string, string, boolean][] = [
    ["Is Cragside open tomorrow", "Cragside is a family favourite.", false],
    [
      "Can dogs go to Alnwick castle",
      "Alnwick Castle grounds and gardens on film.",
      false,
    ],
    [
      "Can dogs go to Alnwick castle",
      "Alnwick Castle does not admit pet dogs.",
      true,
    ],
    ["Is Cragside open tomorrow", "Cragside open Monday only.", false],
    ["Is Cragside open tomorrow", "Cragside last updated 10am.", false],
    [
      "Is Cragside open tomorrow",
      "Cragside closed 24–26 December. Café opens 10am.",
      false,
    ],
    [
      "Can dogs go to Alnwick castle",
      "Alnwick Castle dog policy. Photography is permitted.",
      false,
    ],
  ];
  const actualProbeResults = codexSevenCases.map(([prompt, snippet]) => {
    const planned = planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      prompt,
    });
    assert.ok(planned, `Expected plan for probe prompt: ${prompt}`);
    return hasPrefetchedKeyFactsV1(planned, [snippet], {
      nowMs: probeNowMs,
      timeZone: "Europe/London",
    });
  });
  assert.deepEqual(actualProbeResults, [
    false,
    false,
    true,
    false,
    false,
    false,
    false,
  ]);
  // Additional weekend-only check for Wednesday 30 Dec:
  const cragsideTomorrowPlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Is Cragside open tomorrow",
  })!;
  assert.equal(
    hasPrefetchedKeyFactsV1(
      cragsideTomorrowPlan,
      ["Cragside open weekends only 10am–4pm."],
      { nowMs: probeNowMs, timeZone: "Europe/London" },
    ),
    false,
  );
  assert.equal(
    hasPrefetchedKeyFactsV1(
      cragsideTomorrowPlan,
      ["Cragside estate and gardens open daily 10am–4pm."],
      { nowMs: probeNowMs, timeZone: "Europe/London" },
    ),
    true,
  );

  // 5. Smaller Point #7: sanitizeAssistantSourceTagsV1 strips placeholder & unverified tags outside code!
  const validIds = new Set(["web_real_1"]);
  const dirtyReply = [
    "Cragside opens at 10am [[source:ID]] and dogs on leads are welcome [[source:web_real_1]] [[source:hallucinated_99]].",
    "Inline literal `[[source:ID]]` stays intact.",
    "```md\nExample tag: [[source:ID]]\n```",
  ].join("\n");
  const cleanedReply = sanitizeAssistantSourceTagsV1(dirtyReply, validIds);
  assert.equal(
    cleanedReply,
    [
      "Cragside opens at 10am and dogs on leads are welcome [[cite:web_real_1]].",
      "Inline literal `[[source:ID]]` stays intact.",
      "```md\nExample tag: [[source:ID]]\n```",
    ].join("\n"),
  );

  // 6. Mandatory E2E Runtime Interceptor Test:
  //    - Inspects BOTH URL query parameters AND POST form/JSON bodies!
  //    - Asserts ZERO outgoing fetch calls on all 9 personal/private/non-weather/past-weather prompts!
  //    - Verifies confirmed Gibside with REAL Open-Meteo empty `results: []` sends exact 2 POST form queries,
  //      falls back to Rowlands Gill, and attaches Weather Card labelled "Gibside (near Rowlands Gill)"!
  //    - Verifies degraded Wikipedia-only fallback (HTTP 403/202 on DDG) never triggers fast-path hours closure,
  //      strips [[source:ID]] from model output, and tells the user "Web search is limited right now"!
  const dir = mkdtempSync(join(tmpdir(), "teyrin-w7-privacy-and-gibside-"));
  const originalFetch = globalThis.fetch;
  try {
    const nowMs = Date.parse("2026-12-29T15:15:00.000Z");
    const outgoingRequests: {
      readonly decodedBody: string;
      readonly extractedQuery: string;
      readonly method: string;
      readonly url: string;
    }[] = [];
    const mockState: {
      modelReplyOverride?: string;
      simulateDdgBotBlock: boolean;
    } = {
      simulateDdgBotBlock: false,
    };
    const seenModelToolCounts: number[] = [];

    const readBodyText = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<string> => {
      if (typeof init?.body === "string") return init.body;
      if (init?.body instanceof URLSearchParams) return init.body.toString();
      if (init?.body instanceof Uint8Array) {
        return Buffer.from(init.body).toString("utf8");
      }
      if (input instanceof Request) {
        return await input.clone().text();
      }
      return "";
    };

    const extractQueryFromUrlOrBody = (urlStr: string, bodyText: string) => {
      try {
        const parsedUrl = new URL(urlStr);
        for (const key of ["q", "name", "srsearch", "query"]) {
          const val = parsedUrl.searchParams.get(key);
          if (val) return val;
        }
      } catch {
        // Ignore non-URL
      }
      if (bodyText) {
        if (bodyText.trim().startsWith("{")) {
          try {
            const j = JSON.parse(bodyText) as Record<string, unknown>;
            if (typeof j["query"] === "string") return j["query"];
            const params = j["params"] as Record<string, unknown> | undefined;
            const args = params?.["arguments"] as
              Record<string, unknown> | undefined;
            if (typeof args?.["query"] === "string") return args["query"];
          } catch {
            // Fall through to form parsing
          }
        }
        const form = new URLSearchParams(bodyText);
        for (const key of ["q", "srsearch", "query", "name"]) {
          const val = form.get(key);
          if (val) return val;
        }
      }
      return "";
    };

    const interceptingFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      const bodyText = await readBodyText(input, init);
      const extractedQuery = extractQueryFromUrlOrBody(url, bodyText);
      outgoingRequests.push({
        decodedBody: bodyText,
        extractedQuery,
        method,
        url,
      });

      if (url.includes("mcp.exa.ai")) {
        return new Response("rate limited", { status: 429 });
      }
      if (url.includes("html.duckduckgo.com")) {
        if (mockState.simulateDdgBotBlock) {
          return new Response("bot challenge", { status: 403 });
        }
        return new Response(
          `<html><body><div class="result"><a class="result__a" href="https://www.nationaltrust.org.uk/visit/north-east/gibside">Gibside | National Trust</a><a class="result__snippet">Dogs are welcome on short leads across Gibside woodland trails and outdoor stables seating.</a></div></body></html>`,
          { headers: { "content-type": "text/html" }, status: 200 },
        );
      }
      if (url.includes("geocoding-api.open-meteo.com")) {
        const parsedUrl = new URL(url);
        const name = (parsedUrl.searchParams.get("name") ?? "").toLowerCase();
        if (name === "gibside") {
          // Real live Open-Meteo returns zero candidates for "gibside"!
          return Response.json({ results: [] });
        }
        if (name === "rowlands gill") {
          return Response.json({
            results: [
              {
                admin1: "England",
                admin2: "Gateshead",
                country: "United Kingdom",
                country_code: "GB",
                feature_code: "PPL",
                latitude: 54.9228,
                longitude: -1.7512,
                name: "Rowlands Gill",
                population: 6120,
              },
            ],
          });
        }
        return Response.json({ results: [] });
      }
      if (url.includes("api.open-meteo.com")) {
        const hours = Array.from({ length: 48 }, (_, idx) => {
          const day = idx < 24 ? "2026-12-29" : "2026-12-30";
          return `${day}T${String(idx % 24).padStart(2, "0")}:00`;
        });
        return Response.json({
          current: {
            apparent_temperature: 4,
            temperature_2m: 6,
            time: "2026-12-29T15:00",
            weather_code: 51,
            wind_speed_10m: 16,
          },
          daily: {
            precipitation_probability_max: [40, 35],
            temperature_2m_max: [7, 8],
            temperature_2m_min: [3, 4],
            time: ["2026-12-29", "2026-12-30"],
            weather_code: [51, 51],
            wind_speed_10m_max: [18, 22],
          },
          hourly: {
            apparent_temperature: hours.map(() => 4),
            precipitation_probability: hours.map(() => 30),
            temperature_2m: hours.map(() => 7),
            time: hours,
            weather_code: hours.map(() => 51),
            wind_speed_10m: hours.map(() => 18),
          },
        });
      }
      if (url.includes("en.wikipedia.org")) {
        if (mockState.simulateDdgBotBlock) {
          return Response.json({
            query: {
              search: [
                {
                  snippet:
                    "Cragside was a filming location open 10am in Jurassic World.",
                  title: "Cragside",
                },
              ],
            },
          });
        }
        return makeWikimediaFetchMock()(input, init);
      }
      return new Response("unexpected outbound fetch", { status: 500 });
    };

    globalThis.fetch = interceptingFetch;

    const runtime = await FounderDesktopRuntime.create(
      dir,
      testSession,
      undefined,
      1,
      undefined,
      {
        createDuckDuckGoAdapter: (_fetch, limits, opts) =>
          createDuckDuckGoAdapter(interceptingFetch, limits, {
            ...opts,
            enableCooldown: false,
          }),
        createLocalCliAdapter: ({ policy }) => ({
          route: {
            endpoint: policy.endpointProfile.endpoint,
            id: policy.endpointProfile.id,
            kind: "direct",
          },
          async *stream(request) {
            seenModelToolCounts.push(request.tools?.length ?? 0);
            yield {
              model: request.model,
              occurredAt: new Date(nowMs).toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.started",
            };
            yield {
              content: [
                {
                  text:
                    mockState.modelReplyOverride ??
                    "Helpful direct answer without making unauthorized lookups.",
                  type: "text" as const,
                },
              ],
              finishReason: "stop" as const,
              model: request.model,
              occurredAt: new Date(nowMs).toISOString(),
              provider: policy.endpointProfile.id,
              requestId: request.id,
              type: "response.completed",
              usage: {
                completionTokens: 20,
                promptTokens: 80,
                totalTokens: 100,
              },
            };
          },
        }),
        detectLocalClis: async () => [
          {
            authStatus: "authenticated",
            command: "agy",
            displayName: "Google Antigravity (Subscription)",
            id: "antigravity-cli",
            installHint: "",
            installed: true,
            loginHint: "",
            models: [
              {
                contextTokens: 1_000_000,
                id: "antigravity-cli-default",
                isDefault: true,
                label: "Antigravity Default",
                tier: "strong",
              },
              {
                contextTokens: 1_000_000,
                id: "gemini-4-hydrogen-low",
                label: "Gemini 4 Hydrogen (Low)",
                tier: "fast",
              },
            ],
            path: "/usr/bin/agy",
            version: "1.6.4",
          },
        ],
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
        now: () => nowMs,
      },
    );
    runtime.setAutomaticMemoryPreference("off");
    runtime.saveRegionalPreferences({ regionCountry: "GB" });

    // A. ALL 9 mandatory personal/private/non-weather/historical prompts MUST produce ZERO outgoing fetch calls!
    const zeroFetchPrompts = [
      "Thinking of Tom Baxter tomorrow. Is it any good in shit weather and with dog",
      "Thinking of leaving my husband tomorrow, weather is bad and kids",
      "Thinking about quitting my job, weather is awful and kids are off",
      "Thinking of visiting Sarah Jenkins tomorrow with the kids, bad weather",
      "Is my marriage worth it if it rains",
      "Thinking about cremation in bad weather with family",
      "Temperature for washing towels",
      "rain in python",
      "Weather in London yesterday",
    ];
    for (const sensitiveOrNonWeatherPrompt of zeroFetchPrompts) {
      outgoingRequests.length = 0;
      const conv = runtime.reserveAttachmentConversation();
      for await (const event of runtime.streamChat({
        conversationId: conv,
        prompt: sensitiveOrNonWeatherPrompt,
        routeId: "antigravity-cli",
      })) {
        void event;
      }
      assert.equal(
        outgoingRequests.length,
        0,
        `Prompt "${sensitiveOrNonWeatherPrompt}" MUST trigger ZERO outgoing fetch calls, but saw: ${JSON.stringify(outgoingRequests)}`,
      );
    }

    // B. Confirmed Gibside prompt with real empty Open-Meteo `results: []` ->
    //    exact 2 intended public DDG POST form queries + fallback to Rowlands Gill + card labelled "Gibside (near Rowlands Gill)"!
    outgoingRequests.length = 0;
    seenModelToolCounts.length = 0;
    const gibsideConv = runtime.reserveAttachmentConversation();
    let gibsideFinal = "";
    for await (const event of runtime.streamChat({
      conversationId: gibsideConv,
      prompt:
        "Thinking of gibside tomorrow. Is it any good in shit weather and with dog",
      routeId: "antigravity-cli",
    })) {
      if (
        event.type === "chat.completed" &&
        typeof event.content === "string"
      ) {
        gibsideFinal = event.content;
      }
    }
    const ddgFormQueries = outgoingRequests
      .filter((r) => r.url.includes("html.duckduckgo.com"))
      .map((r) => r.extractedQuery)
      .sort();
    assert.deepEqual(ddgFormQueries, [
      "gibside dogs allowed visitor policy",
      "gibside rainy day indoor cafe shelter visitor info",
    ]);
    const openMeteoGeoNames = outgoingRequests
      .filter((r) => r.url.includes("geocoding-api.open-meteo.com"))
      .map((r) => r.extractedQuery);
    assert.deepEqual(openMeteoGeoNames, ["Rowlands Gill"]);
    assert.equal(
      seenModelToolCounts[0],
      0,
      "Confirmed Gibside with verified Rowlands Gill nearby forecast answers in 1 fast AI call!",
    );
    const cardMatch = /```teyrin-weather\n([\s\S]+?)\n```/u.exec(gibsideFinal);
    assert.ok(
      cardMatch?.[1],
      "Expected Weather Forecast Card on Gibside reply",
    );
    assert.equal(
      (JSON.parse(cardMatch[1]) as { location: string }).location,
      "Gibside (near Rowlands Gill)",
    );

    // C. Smaller Point #4 & #7: Degraded search (DDG HTTP 403 -> Wikipedia fallback) on "Is Cragside open tomorrow":
    //    - NEVER treats Wikipedia "10am" snippet as decisive hours fast-path evidence (keeps tools > 0!)
    //    - Strips literal `[[source:ID]]` emitted by model
    //    - Surfaces "Web search is limited right now" + official Cragside link!
    mockState.simulateDdgBotBlock = true;
    mockState.modelReplyOverride =
      "I could not confirm tomorrow's exact opening hours for Cragside [[source:ID]].";
    outgoingRequests.length = 0;
    seenModelToolCounts.length = 0;
    const cragsideConv = runtime.reserveAttachmentConversation();
    let cragsideFinal = "";
    for await (const event of runtime.streamChat({
      conversationId: cragsideConv,
      prompt: "Is Cragside open tomorrow",
      routeId: "antigravity-cli",
    })) {
      if (
        event.type === "chat.completed" &&
        typeof event.content === "string"
      ) {
        cragsideFinal = event.content;
      }
    }
    assert.ok(
      (seenModelToolCounts[0] ?? 0) > 0,
      "Wikipedia-only fallback MUST NOT close tools on 'hours' queries",
    );
    assert.equal(
      cragsideFinal.includes("[[source:ID]]"),
      false,
      `Final reply must strip [[source:ID]]: ${cragsideFinal}`,
    );
    assert.match(cragsideFinal, /Web search is limited right now/iu);
    assert.match(
      cragsideFinal,
      /nationaltrust\.org\.uk\/visit\/north-east\/cragside/iu,
    );

    runtime.close();
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Wave 8 (Codex Findings 1 & 3 + Claude Finding 1): 16/16 evidence probe passes, person-before-preposition & bare generic venues & first-name+place-surname trigger 0 calls, while meeting Sarah at Gibside extracts ONLY Gibside", async () => {
  const baseInput = {
    attachedImagesCount: 0,
    classification: "internal" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    reviewOnly: false,
    scheduledReadOnly: false,
  };

  // 1. All 16 rows of Codex's Wave 7 runnable evidence probe:
  const hours = "Is Cragside open tomorrow";
  const dogs = "Can dogs go to Alnwick castle";
  const codex16Matrix: readonly [string, string, boolean][] = [
    [hours, "Cragside is a family favourite.", false],
    [hours, "Cragside opening times for the summer 2023 season.", false],
    [hours, "Cragside is in Northumberland.", false],
    [dogs, "Alnwick Castle grounds and gardens on film.", false],
    [dogs, "Alnwick Castle photography guide.", false],
    [dogs, "Alnwick Castle does not admit pet dogs.", true],
    [dogs, "Alnwick Garden allows dogs.", false],
    [hours, "Cragside open Monday only.", false],
    [hours, "Cragside last updated 10am.", false],
    [hours, "Cragside closed 24–26 December. Café opens 10am.", false],
    [dogs, "Alnwick Castle dog policy. Photography is permitted.", false],
    [hours, "Cragside open 24 December 2026 from 10am to 4pm.", false],
    [hours, "Cragside is open 10am to 5pm in July and August.", false],
    [
      dogs,
      "Alnwick Castle welcomes families. Dogs are welcome at nearby pubs.",
      false,
    ],
    [dogs, "Alnwick Castle 2019. Dogs permitted.", false],
    [
      hours,
      "Cragside is open Wednesday 30 December 2026 from 10am to 4pm.",
      true,
    ],
  ];
  for (const [prompt, snippet, expected] of codex16Matrix) {
    const planned = planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      prompt,
    });
    assert.ok(planned, `Expected plan for "${prompt}"`);
    const actual = hasPrefetchedKeyFactsV1(planned, [snippet], {
      nowMs: Date.parse("2026-12-29T15:00:00Z"),
      timeZone: "Europe/London",
    });
    assert.equal(
      actual,
      expected,
      `Evidence check mismatch for "${snippet}": expected ${expected}, got ${actual}`,
    );
  }

  // 2. Codex Finding 1 & Claude Finding 1 zero-request privacy rejection prompts:
  const mustBeUndefinedPrompts = [
    "Thinking of visiting Sarah at the park tomorrow with the kids in rain",
    "Can dogs go to Sarah Jones at the beach",
    "Can dogs go to Sarah Jones beach",
    "Thinking of visiting the local park tomorrow in rain with the dog",
    "Is the beach any good in bad weather tomorrow with a dog",
    "Thinking of visiting Emma Woods tomorrow with the kids, bad weather",
    "Thinking of visiting Sarah Hill tomorrow with the kids, bad weather",
    "Can I take my dog to Sarah Hill",
    "Is Stanley good with dogs in bad weather",
    "Is Newcastle women's centre open tomorrow",
  ];
  for (const prompt of mustBeUndefinedPrompts) {
    assert.equal(
      planQuickEverydayPublicPrefetchV1({ ...baseInput, prompt }),
      undefined,
      `Prefetch plan MUST be undefined for "${prompt}"`,
    );
    assert.equal(
      planQuickWeatherFastPathV1({ ...baseInput, prompt }),
      undefined,
      `Weather fast-path plan MUST be undefined for "${prompt}"`,
    );
    assert.equal(
      extractPlaceGallerySubjectV1({ prompt }),
      undefined,
      `Gallery subject MUST be undefined for "${prompt}"`,
    );
  }

  // 3. Genuine landmarks & venues MUST keep working:
  for (const validLandmark of [
    "St Mary's Lighthouse",
    "St James' Park",
    "King's Park",
    "Queen's Park",
    "Lord's Cricket Ground",
    "Jesmond Dene",
    "Bolton Abbey",
    "Paultons Park",
    "Castle Howard",
    "Stanley Park",
    "Chester Zoo",
    "Gibside",
    "Alnwick Castle",
  ]) {
    assert.equal(
      isConfirmedPublicDestinationV1(validLandmark),
      true,
      `Expected "${validLandmark}" to remain a confirmed public destination`,
    );
  }

  // 4. "Thinking of meeting Sarah at Gibside tomorrow in bad weather with dog" ->
  //    extracts ONLY "Gibside" with ZERO "sarah" in weatherLocation or queries!
  const gibsideMeeting = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt:
      "Thinking of meeting Sarah at Gibside tomorrow in bad weather with dog",
  });
  assert.ok(gibsideMeeting, "Expected plan for meeting Sarah at Gibside");
  assert.equal(gibsideMeeting.weatherLookup?.location, "Gibside");
  assert.deepEqual(gibsideMeeting.queries, [
    "Gibside dogs allowed visitor policy",
    "Gibside rainy day indoor cafe shelter visitor info",
  ]);
  assert.equal(
    JSON.stringify({
      placeSubject: gibsideMeeting.placeSubject,
      queries: gibsideMeeting.queries,
      requiredKeywords: gibsideMeeting.requiredKeywords,
      targetSubject: gibsideMeeting.targetSubject,
      weatherLookup: gibsideMeeting.weatherLookup,
    })
      .toLowerCase()
      .includes("sarah"),
    false,
    "Person name 'sarah' MUST NEVER appear in any outbound prefetch field",
  );

  // 5. weather_outing synthesis guidance explicitly warns against unconfirmed entry hours & indoor café dog assumptions:
  const formattedGuidance = formatPrefetchedPublicWebContextMessage(
    [
      {
        query: "Gibside dogs allowed visitor policy",
        results: [
          {
            snippet: "Dogs on leads are welcome across the grounds.",
            sourceId: "web_gibside_1",
            title: "Gibside | National Trust",
            url: "https://www.nationaltrust.org.uk/visit/north-east/gibside",
          },
        ],
      },
    ],
    {
      nowMs: Date.parse("2026-12-29T15:00:00Z"),
      plan: gibsideMeeting,
      timeZone: "Europe/London",
      weatherSummary:
        "Gibside (near Rowlands Gill): 4–8°C, Best window: 9am–12pm",
    },
  );
  assert.match(
    formattedGuidance,
    /Do NOT recommend a specific morning entry hour \(such as 9am\) unless the gathered evidence explicitly confirms the venue is open at that hour/u,
  );
  assert.match(
    formattedGuidance,
    /Verify from the gathered evidence that dogs are allowed inside the café before suggesting indoor café seating as the rainy fallback/u,
  );
});

test("Wave 9 Findings 2 & 4: surname-like place-word rule rejects ALL personal names fairly while preserving known UK places, blocks Preston/Lincoln dog-weather shortcuts, and accepts 'closed until' / 'reopens' / 'open every day except' for 30 Dec 2026", () => {
  const baseInput = {
    attachedImagesCount: 0,
    classification: "internal" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    reviewOnly: false,
    scheduledReadOnly: false,
  };

  // Finding 2: Diverse personal names + surname-like place nouns & ambiguous towns MUST return undefined:
  for (const namePrompt of [
    "Thinking of visiting Gemma Woods tomorrow with the kids, bad weather",
    "Thinking of visiting Zoe Hill tomorrow with the kids, bad weather",
    "Thinking of visiting Priya Park tomorrow with the kids, bad weather",
    "Thinking of visiting Mohammed Hall tomorrow with the kids, bad weather",
    "Thinking of visiting Natalie Wood tomorrow with the kids, bad weather",
    "Gemma Woods",
    "Zoe Hill",
    "Priya Park",
    "Mohammed Hall",
    "Natalie Wood",
    "Is Preston good with dogs in bad weather",
    "Is Lincoln good with dogs in bad weather",
  ]) {
    assert.equal(
      planQuickEverydayPublicPrefetchV1({ ...baseInput, prompt: namePrompt }),
      undefined,
      `Expected prefetch plan undefined for "${namePrompt}"`,
    );
    assert.equal(
      planQuickWeatherFastPathV1({ ...baseInput, prompt: namePrompt }),
      undefined,
      `Expected weather fast path undefined for "${namePrompt}"`,
    );
    assert.equal(
      extractPlaceGallerySubjectV1({ prompt: namePrompt }),
      undefined,
      `Expected gallery subject undefined for "${namePrompt}"`,
    );
  }

  // Known UK places MUST still pass:
  for (const ukPlace of [
    "Jesmond Dene",
    "Bolton Abbey",
    "Castle Howard",
    "Paultons Park",
    "Saltwell Park",
    "Hardwick Park",
    "Bamburgh Beach",
    "Alnwick Castle",
    "Alnwick Garden",
    "Cragside",
    "Gibside",
    "Beamish",
    "St Mary's Lighthouse",
    "St James' Park",
    "King's Park",
  ]) {
    assert.equal(
      isConfirmedPublicDestinationV1(ukPlace),
      true,
      `Expected "${ukPlace}" to remain a confirmed public destination`,
    );
  }
  for (const fastUkQuery of [
    "Is Jesmond Dene open tomorrow",
    "Is Bolton Abbey open tomorrow",
    "Is Castle Howard open tomorrow",
    "Is Paultons Park open tomorrow",
  ]) {
    assert.ok(
      planQuickEverydayPublicPrefetchV1({ ...baseInput, prompt: fastUkQuery }),
      `Expected fast prefetch plan for "${fastUkQuery}"`,
    );
  }

  // Finding 4: All 4 closure/reopen/exception phrasings MUST return true for Wed 30 Dec 2026:
  const cragsideHoursPlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Is Cragside open tomorrow",
  });
  assert.ok(cragsideHoursPlan);
  const dec29NowMs = Date.parse("2026-12-29T15:00:00Z");
  for (const line of [
    "Cragside is open every day except 24-26 December",
    "Cragside House is closed until 14 February 2027",
    "Cragside House closed until March",
    "Cragside reopens 14 February 2027",
  ]) {
    assert.equal(
      hasPrefetchedKeyFactsV1(cragsideHoursPlan, [line], {
        nowMs: dec29NowMs,
        timeZone: "Europe/London",
      }),
      true,
      `Expected decisive hours evidence=true on 30 Dec 2026 for: "${line}"`,
    );
  }
});

test("Fix 1 (P0): blocks person names joined to shops (outside/behind/from, short & long) and bare ambiguous chains across BOTH search and geocoding", async () => {
  const baseInput = {
    attachedImagesCount: 0,
    classification: "public" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    pace: "quick" as const,
    reviewOnly: false,
    scheduledReadOnly: false,
  };

  const blockedPrompts = [
    // Short names with outside / behind / from
    "Is Sam outside Tesco open tomorrow?",
    "What's the weather for Jo behind Greggs tomorrow?",
    "Can I meet Tom from Boots in bad weather tomorrow?",
    "Is Dave outside the coffee shop open?",
    // Long hyphenated / multi-word names with outside / behind / from
    "Is Bartholomew Featherstonehaugh-Smythe outside Sainsbury's open tomorrow?",
    "What's the weather for Alexandra Kensington-Whitmore behind Greggs tomorrow?",
    "Thinking of meeting Christopher Montgomery-Fitzwilliam from Boots tomorrow in bad weather",
    "Can dogs go with Bartholomew Featherstonehaugh-Smythe outside Costa?",
    // Bare ambiguous chain brands without branch/town
    "Is Greggs open tomorrow?",
    "What's the weather at Tesco tomorrow?",
    "What time does Sainsbury's close?",
    "Is Boots dog friendly?",
    // Unknown venue
    "Is Blorptown Emporium open tomorrow?",
  ];

  const [weatherTool] = await import("../src/main/weather-tools.js").then((m) =>
    m.buildWeatherTools({
      fetchImplementation: async (input) => {
        throw new Error(
          `Unexpected outgoing geocoding fetch: ${String(input)}`,
        );
      },
    }),
  );

  for (const prompt of blockedPrompts) {
    assert.equal(
      planQuickEverydayPublicPrefetchV1({ ...baseInput, prompt }),
      undefined,
      `Expected no web prefetch for "${prompt}"`,
    );
    assert.equal(
      planQuickWeatherFastPathV1({ ...baseInput, prompt }),
      undefined,
      `Expected no weather fast-path for "${prompt}"`,
    );
    assert.equal(
      extractPlaceGallerySubjectV1({ prompt }),
      undefined,
      `Expected no gallery lookup for "${prompt}"`,
    );
  }

  for (const personShopClause of [
    "Sam outside Tesco",
    "Jo behind Greggs",
    "Tom from Boots",
    "Bartholomew Featherstonehaugh-Smythe outside Sainsbury's",
    "Alexandra Kensington-Whitmore behind Greggs",
    "Christopher Montgomery-Fitzwilliam from Boots",
    "Dave outside the coffee shop",
    "Sarah's Tesco",
  ]) {
    assert.equal(
      containsPersonOrSpatialShopClauseV1(personShopClause),
      true,
      `Expected spatial/person shop clause detected for "${personShopClause}"`,
    );
    const geoRes = await weatherTool!.execute(
      { location: personShopClause, preferredCountryCode: "GB" },
      undefined,
    );
    assert.equal(geoRes.status, "error");
    assert.match(geoRes.content, /which town or branch/iu);
  }

  for (const bareChain of [
    "Tesco",
    "Greggs",
    "Sainsbury's",
    "Boots",
    "Costa",
  ]) {
    assert.equal(isBareAmbiguousChainBrandV1(bareChain), true, bareChain);
    assert.equal(isConfirmedPublicDestinationV1(bareChain), false, bareChain);
    const geoRes = await weatherTool!.execute(
      { location: bareChain, preferredCountryCode: "GB" },
      undefined,
    );
    assert.equal(geoRes.status, "error");
    assert.match(geoRes.content, /which town or branch/iu);
  }

  assert.equal(
    detectAmbiguousShopOrPersonVenueClarificationV1("Is Greggs open tomorrow?")
      ?.kind,
    "ambiguous_chain",
  );
  assert.equal(
    detectAmbiguousShopOrPersonVenueClarificationV1(
      "Is Bartholomew Featherstonehaugh-Smythe outside Sainsbury's open tomorrow?",
    )?.kind,
    "person_with_venue",
  );

  // Confirmed attraction & confirmed chain branch still pass cleanly:
  assert.equal(isConfirmedPublicDestinationV1("Tesco Alnwick"), true);
  assert.equal(isConfirmedPublicDestinationV1("Sainsbury's Alnwick"), true);
  assert.equal(isConfirmedPublicDestinationV1("McDonald's Alnwick"), true);
  assert.ok(
    planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      prompt: "What time does Tesco Alnwick close",
    }),
  );
  assert.ok(
    planQuickEverydayPublicPrefetchV1({
      ...baseInput,
      prompt: "Can dogs go to Alnwick Castle?",
    }),
  );
});

test("Fix 5: frozen-clock opening-hours matrix rejects today/yesterday/irrelevant holidays, handles both date orders, and intersects hours with weather", () => {
  const dec29NowMs = Date.parse("2026-12-29T15:00:00Z"); // Tomorrow = Wed 30 Dec 2026
  const xmasEveNowMs = Date.parse("2026-12-24T15:00:00Z"); // Tomorrow = Christmas Day 25 Dec 2026
  const baseInput = {
    attachedImagesCount: 0,
    classification: "public" as const,
    codingSessionActive: false,
    conversationFilesCount: 0,
    effectiveChatMode: "ask",
    googleWorkspaceIsolated: false,
    hasActiveCodeWorkspace: false,
    hasExtraTools: false,
    hasSlashExpansion: false,
    heavyWorkflow: false,
    isPrivate: false,
    pace: "quick" as const,
    reviewOnly: false,
    scheduledReadOnly: false,
  };

  const hoursPlan = planQuickEverydayPublicPrefetchV1({
    ...baseInput,
    prompt: "Is Cragside open tomorrow",
  });
  assert.ok(hoursPlan);

  const rejectOnDec30 = [
    "Cragside is open today 10am-4pm.",
    "Cragside is closed right now.",
    "Cragside was open yesterday 10am-4pm.",
    "Cragside closed last week for repairs.",
    "Cragside is closed on Christmas Day.",
    "Cragside is closed Boxing Day.",
    "Cragside is closed New Year's Day.",
    "Cragside is closed over Christmas.",
    "Cragside is closed Easter Sunday.",
    "Cragside is closed Good Friday.",
    "Cragside is open Bank Holiday Monday 10am-4pm.",
    "Cragside is closed 5-20 January, reopens 21 January.",
    "Cragside is closed January 5-20, reopens January 21.",
    "Cragside is closed from January 5 until January 20.",
    "Cragside is closed from 5 January until 20 January.",
    "Cragside winter closure: Jan 5 to Feb 14.",
    "Cragside closed Dec 31 to Jan 2.",
  ];
  for (const snippet of rejectOnDec30) {
    assert.equal(
      hasPrefetchedKeyFactsV1(hoursPlan, [snippet], {
        nowMs: dec29NowMs,
        timeZone: "Europe/London",
      }),
      false,
      `Expected false on 30 Dec 2026 for: "${snippet}"`,
    );
  }

  // Same holiday snippet IS decisive when tomorrow actually IS Christmas Day:
  assert.equal(
    hasPrefetchedKeyFactsV1(
      hoursPlan,
      ["Cragside is closed on Christmas Day."],
      { nowMs: xmasEveNowMs, timeZone: "Europe/London" },
    ),
    true,
  );
  // Same cross-month range IS decisive on 1 Jan 2027 (frozen clock 31 Dec 2026):
  const dec31NowMs = Date.parse("2026-12-31T15:00:00Z");
  assert.equal(
    hasPrefetchedKeyFactsV1(hoursPlan, ["Cragside closed Dec 31 to Jan 2."], {
      nowMs: dec31NowMs,
      timeZone: "Europe/London",
    }),
    true,
  );
  // General daily hours still match on 30 Dec:
  assert.equal(
    hasPrefetchedKeyFactsV1(
      hoursPlan,
      ["Cragside is open daily 10am-4pm, closed 24-26 December."],
      { nowMs: dec29NowMs, timeZone: "Europe/London" },
    ),
    true,
  );

  // Entry-time × usable weather intersection:
  const dryEarlySlots = [
    { hour: 9, rainPct: 10 },
    { hour: 10, rainPct: 15 },
    { hour: 11, rainPct: 20 },
    { hour: 12, rainPct: 70 },
    { hour: 13, rainPct: 80 },
  ];
  const overlap = intersectOpeningHoursWithWeatherWindowV1({
    hourlySlots: dryEarlySlots,
    openingHoursText: "Gates open daily 11am-4pm.",
    requestedDate: { day: 30, month: 12, year: 2026 },
    requestedDay: "tomorrow",
  });
  assert.equal(overlap.status, "matched");
  assert.deepEqual(overlap.dryVisitWindow, {
    endHour: 12,
    hours: 1,
    startHour: 11,
  });

  const noOverlap = intersectOpeningHoursWithWeatherWindowV1({
    hourlySlots: [
      { hour: 9, rainPct: 10 },
      { hour: 10, rainPct: 20 },
      { hour: 11, rainPct: 75 },
      { hour: 12, rainPct: 80 },
    ],
    openingHoursText: "Gates open daily 11am-4pm.",
    requestedDate: { day: 30, month: 12, year: 2026 },
    requestedDay: "tomorrow",
  });
  assert.equal(noOverlap.status, "matched");
  assert.equal(noOverlap.dryVisitWindow, null);
  assert.match(noOverlap.summary, /no dry overlap after opening at 11:00/iu);

  const unconfirmed = intersectOpeningHoursWithWeatherWindowV1({
    hourlySlots: dryEarlySlots,
    openingHoursText: "Cragside was open yesterday 10am-4pm.",
    requestedDate: { day: 30, month: 12, year: 2026 },
    requestedDay: "tomorrow",
  });
  assert.equal(unconfirmed.status, "hours_unconfirmed");
});

test("a chat with a chart comes back from a phone without a duplicate", async () => {
  const chartAnswer =
    'Costs rose.\n\n```teyrin-chart\n{"labels":["2024","2025"],"series":[{"name":"Rent","values":[900,950]}],"title":"Rent","type":"line","unit":"£"}\n```';
  const directory = mkdtempSync(join(tmpdir(), "teyrin-chart-sync-"));
  let runtime: FounderDesktopRuntime | undefined;
  try {
    runtime = await FounderDesktopRuntime.create(
      directory,
      testSession,
      undefined,
      1,
      undefined,
      {
        discoverOllamaModels: async () => [],
        encryption: testEncryption,
      },
    );
    const chat = {
      archived: false,
      id: "conv_chart",
      messages: [
        { content: "Chart my rent", role: "user" as const },
        { content: chartAnswer, role: "assistant" as const },
      ],
      pinned: false,
      projectId: null,
      title: "Rent",
      updatedAt: "2026-12-31T10:00:00.000Z",
    };
    runtime.applyCloudSyncConversation(chat);
    const back = runtime.applyCloudSyncConversation({
      ...chat,
      messages: [
        chat.messages[0]!,
        {
          content: phoneReadableAnswerV1(chartAnswer),
          role: "assistant" as const,
        },
        { content: "And next year?", role: "user" as const },
      ],
      updatedAt: "2026-12-31T10:05:00.000Z",
    });
    assert.equal(back.action, "updated");
    const kept = runtime
      .exportCloudSyncConversations([])
      .conversations.filter(({ id }) => id.startsWith("conv_chart"));
    assert.equal(kept.length, 1);
    assert.equal(kept[0]?.messages.length, 3);
    assert.equal(kept[0]?.messages[1]?.content, chartAnswer);
  } finally {
    await runtime?.dispose();
    rmSync(directory, { force: true, recursive: true });
  }
});
