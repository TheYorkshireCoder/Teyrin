import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  ResearchProviderError,
  assertPublicResearchFetchUrlV1,
  fetchPublicPagePhotoV1,
  fetchPublicResearchSourceV1,
  extractReadablePublicTextV1,
  pinnedPublicResearchLookupV1,
  type PublicResearchHttpResponseV1,
} from "./index.js";

const limits = { maxBytes: 128, maxResults: 5, timeoutMs: 1_000 } as const;

async function expectCode(
  operation: Promise<unknown>,
  code:
    | "cancelled"
    | "invalid_response"
    | "limit_exceeded"
    | "network"
    | "provider"
    | "timeout",
): Promise<void> {
  await assert.rejects(
    operation,
    (error: unknown) =>
      error instanceof ResearchProviderError && error.code === code,
  );
}

function response(
  body: readonly string[],
  overrides: Partial<PublicResearchHttpResponseV1> = {},
): PublicResearchHttpResponseV1 {
  return {
    body: (async function* () {
      for (const chunk of body) yield new TextEncoder().encode(chunk);
    })(),
    headers: { "content-type": "text/plain; charset=utf-8" },
    statusCode: 200,
    ...overrides,
  };
}

test("pins a validated public DNS address for HTTPS fetch", async () => {
  let requestedAddress = "";
  const content = "Public source text.";
  const fetched = await fetchPublicResearchSourceV1(
    { limits, url: "https://example.com/public" },
    {
      lookup: async (hostname) => {
        assert.equal(hostname, "example.com");
        return [{ address: "93.184.216.34", family: 4 }];
      },
      request: async (_url, address) => {
        requestedAddress = address.address;
        return response([content]);
      },
    },
  );
  assert.equal(fetched.contentType, "text/plain");
  assert.equal(fetched.extractionVersion, "readable-html-v1");
  assert.equal(
    fetched.rawContentHash,
    createHash("sha256").update(content, "utf8").digest("hex"),
  );
  assert.equal(fetched.truncated, false);
  assert.equal(requestedAddress, "93.184.216.34");
  assert.equal(fetched.content, content);
  assert.equal(
    fetched.contentHash,
    createHash("sha256").update(content, "utf8").digest("hex"),
  );
});

test("extracts readable HTML deterministically and drops active content", () => {
  const extracted = extractReadablePublicTextV1(
    '<html><head><style>.x{display:none}</style><script>alert(1)</script></head><body><header>Noise</header><main><h1>Public title</h1><p>First &amp; important fact.</p><div class="cookie-consent">Accept cookies</div><p>Second fact.</p></main></body></html>',
    "text/html; charset=utf-8",
    10_000,
  );
  assert.equal(
    extracted.content,
    "Public title\nFirst & important fact.\nSecond fact.",
  );
  assert.equal(extracted.extractionVersion, "readable-html-v1");
  assert.equal(extracted.truncated, false);
});

test("a website with several feature articles keeps the full main content", () => {
  const extracted = extractReadablePublicTextV1(
    "<main><h1>Field management</h1><article><h2>Plan</h2><p>Track revisions.</p></article><article><h2>Record</h2><p>Pin issues.</p></article><section><h2>Close out</h2></section></main>",
    "text/html",
    10_000,
  );
  assert.equal(
    extracted.content,
    "Field management\nPlan\nTrack revisions.\nRecord\nPin issues.\nClose out",
  );
  assert.equal(extracted.truncated, false);
});

test("rejects private, encoded and ambiguous fetch targets", () => {
  for (const url of [
    "https://127.0.0.1/private",
    "https://2130706433/private",
    "https://[::ffff:127.0.0.1]/private",
    "https://example.com:443/private",
    "https://xn--example-dma.com/private",
  ]) {
    assert.throws(
      () => assertPublicResearchFetchUrlV1(url),
      ResearchProviderError,
    );
  }
});

test("rejects any special address in a multi-address DNS result", async () => {
  await assert.rejects(
    fetchPublicResearchSourceV1(
      { limits, url: "https://example.com/private" },
      {
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "192.168.1.4", family: 4 },
        ],
        request: async () => response(["should not run"]),
      },
    ),
    ResearchProviderError,
  );
});

test("rejects redirects, binary content and streamed over-limit bodies", async () => {
  await assert.rejects(
    fetchPublicResearchSourceV1(
      { limits, url: "https://example.com/redirect" },
      {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        request: async () => response([], { statusCode: 302 }),
      },
    ),
    ResearchProviderError,
  );
  await assert.rejects(
    fetchPublicResearchSourceV1(
      { limits, url: "https://example.com/file" },
      {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        request: async () =>
          response(["binary"], {
            headers: { "content-type": "application/pdf" },
          }),
      },
    ),
    ResearchProviderError,
  );
  await assert.rejects(
    fetchPublicResearchSourceV1(
      { limits: { ...limits, maxBytes: 4 }, url: "https://example.com/large" },
      {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        request: async () => response(["123", "456"]),
      },
    ),
    ResearchProviderError,
  );
});

test("bounds DNS lookup with the same deadline used for the request", async () => {
  let lookupAborted = false;
  let requestStarted = false;
  const pending = fetchPublicResearchSourceV1(
    {
      limits: { ...limits, timeoutMs: 20 },
      url: "https://example.com/slow-dns",
    },
    {
      lookup: async (_hostname, signal) => {
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            lookupAborted = true;
            resolve();
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              lookupAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return [{ address: "93.184.216.34", family: 4 }];
      },
      request: async () => {
        requestStarted = true;
        return response(["should not run"]);
      },
    },
  );
  await expectCode(pending, "timeout");
  assert.equal(lookupAborted, true);
  assert.equal(requestStarted, false);
});

test("cancels a DNS lookup and does not start HTTPS egress", async () => {
  const controller = new AbortController();
  let lookupAborted = false;
  let requestStarted = false;
  const pending = fetchPublicResearchSourceV1(
    {
      limits,
      signal: controller.signal,
      url: "https://example.com/cancel-dns",
    },
    {
      lookup: async (_hostname, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              lookupAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return [{ address: "93.184.216.34", family: 4 }];
      },
      request: async () => {
        requestStarted = true;
        return response(["should not run"]);
      },
    },
  );
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  controller.abort();
  await expectCode(pending, "cancelled");
  assert.equal(lookupAborted, true);
  assert.equal(requestStarted, false);
});

test("aborts a body stream on the shared deadline and cancels the response", async () => {
  let responseCancelled = false;
  let requestSignal: AbortSignal | undefined;
  const pending = fetchPublicResearchSourceV1(
    {
      limits: { ...limits, timeoutMs: 20 },
      url: "https://example.com/slow-body",
    },
    {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async (_url, _address, context) => {
        requestSignal = context.signal;
        return {
          body: (async function* () {
            yield new TextEncoder().encode("first");
            await new Promise<void>((resolve) => {
              context.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            yield new TextEncoder().encode("second");
          })(),
          cancel: () => {
            responseCancelled = true;
          },
          headers: { "content-type": "text/plain" },
          statusCode: 200,
        };
      },
    },
  );
  await expectCode(pending, "timeout");
  assert.equal(requestSignal?.aborted, true);
  assert.equal(responseCancelled, true);
});

test("cancels a body stream when the caller aborts", async () => {
  const controller = new AbortController();
  let responseCancelled = false;
  const pending = fetchPublicResearchSourceV1(
    {
      limits,
      signal: controller.signal,
      url: "https://example.com/cancel-body",
    },
    {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async (_url, _address, context) => ({
        body: (async function* () {
          await new Promise<void>((resolve) => {
            context.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          yield new TextEncoder().encode("never accepted");
        })(),
        cancel: () => {
          responseCancelled = true;
        },
        headers: { "content-type": "text/plain" },
        statusCode: 200,
      }),
    },
  );
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  controller.abort();
  await expectCode(pending, "cancelled");
  assert.equal(responseCancelled, true);
});

test("follows up to 3 safe HTTPS redirects and re-validates DNS on every hop", async () => {
  const lookedUpHosts: string[] = [];
  const requestedUrls: string[] = [];
  const fetched = await fetchPublicResearchSourceV1(
    {
      limits: { ...limits, maxBytes: 1_024 },
      url: "https://start.example.com/a",
    },
    {
      lookup: async (hostname) => {
        lookedUpHosts.push(hostname);
        return [{ address: "93.184.216.34", family: 4 }];
      },
      request: async (url) => {
        requestedUrls.push(url.toString());
        if (url.href === "https://start.example.com/a") {
          return response([], {
            headers: { location: "/step-2" },
            statusCode: 301,
          });
        }
        if (url.href === "https://start.example.com/step-2") {
          return response([], {
            headers: { location: "https://mid.example.org/step-3" },
            statusCode: 302,
          });
        }
        if (url.href === "https://mid.example.org/step-3") {
          return response([], {
            headers: { location: "https://final.example.net/article" },
            statusCode: 308,
          });
        }
        return response(["Final redirected content."]);
      },
    },
  );
  assert.deepEqual(lookedUpHosts, [
    "start.example.com",
    "start.example.com",
    "mid.example.org",
    "final.example.net",
  ]);
  assert.equal(requestedUrls.length, 4);
  assert.equal(fetched.url, "https://final.example.net/article");
  assert.equal(fetched.requestedUrl, "https://start.example.com/a");
  assert.equal(fetched.content, "Final redirected content.");
});

test("blocks more than 3 redirects and SSRF redirect targets", async () => {
  // 4 redirects exceeds the maximum of 3
  await expectCode(
    fetchPublicResearchSourceV1(
      { limits, url: "https://loop.example.com/0" },
      {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        request: async (url) => {
          const next = Number(url.pathname.slice(1)) + 1;
          return response([], {
            headers: { location: `/${next}` },
            statusCode: 302,
          });
        },
      },
    ),
    "invalid_response",
  );

  // Direct SSRF redirect targets (loopback, LAN, cloud metadata, HTTP)
  for (const target of [
    "https://127.0.0.1/admin",
    "http://169.254.169.254/latest/meta-data/",
    "https://169.254.169.254/latest/meta-data/",
    "https://192.168.1.1/router",
    "https://localhost/internal",
    "http://example.com/downgrade",
  ]) {
    let secondHopCalled = false;
    await expectCode(
      fetchPublicResearchSourceV1(
        { limits, url: "https://public.example.com/start" },
        {
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          request: async (url) => {
            if (url.hostname === "public.example.com") {
              return response([], {
                headers: { location: target },
                statusCode: 302,
              });
            }
            secondHopCalled = true;
            return response(["should never fetch"]);
          },
        },
      ),
      "invalid_response",
    );
    assert.equal(secondHopCalled, false, `must block redirect to ${target}`);
  }

  // DNS rebinding / private DNS resolution on redirect hop
  let privateHopFetched = false;
  await expectCode(
    fetchPublicResearchSourceV1(
      { limits, url: "https://public.example.com/start" },
      {
        lookup: async (hostname) =>
          hostname === "public.example.com"
            ? [{ address: "93.184.216.34", family: 4 }]
            : [{ address: "169.254.169.254", family: 4 }],
        request: async (url) => {
          if (url.hostname === "public.example.com") {
            return response([], {
              headers: { location: "https://rebind.example.com/meta" },
              statusCode: 302,
            });
          }
          privateHopFetched = true;
          return response(["should never fetch"]);
        },
      },
    ),
    "invalid_response",
  );
  assert.equal(privateHopFetched, false);
});

test("supports application/json and strips nav/footer/svg/noscript with expanded entity decoding", async () => {
  const jsonFetched = await fetchPublicResearchSourceV1(
    {
      limits: { ...limits, maxBytes: 1_024 },
      url: "https://api.example.com/weather.json",
    },
    {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () =>
        response(['{"city":"Leeds","tempC":11,"condition":"Cloudy"}'], {
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
    },
  );
  assert.equal(jsonFetched.contentType, "application/json");
  assert.match(jsonFetched.content, /"city": "Leeds"/);
  assert.match(jsonFetched.content, /"tempC": 11/);

  const html = `<html><body>
    <nav><a href="/">Menu</a></nav>
    <noscript>Enable JS</noscript>
    <svg><text>IconText</text></svg>
    <style>.a { color: red; }</style>
    <script>window.bad = true;</script>
    <article>
      <h1>Leeds Weather</h1>
      <p>Today&rsquo;s high is 12&deg;C &mdash; &lsquo;mild&rsquo; for &pound;0.</p>
    </article>
    <footer>Copyright 2026</footer>
  </body></html>`;
  const extracted = extractReadablePublicTextV1(html, "text/html", 10_000);
  assert.equal(
    extracted.content,
    "Leeds Weather\nToday’s high is 12°C — ‘mild’ for £0.",
  );
  assert.equal(extracted.content.includes("Menu"), false);
  assert.equal(extracted.content.includes("Enable JS"), false);
  assert.equal(extracted.content.includes("IconText"), false);
  assert.equal(extracted.content.includes("Copyright"), false);
});

test("adversarial 2 MB unclosed HTML inputs finish linearly well under 200ms", () => {
  const payloads = [
    ["unclosed div", "<div ".repeat(400_000)],
    ["unclosed script", "<script ".repeat(250_000)],
    ["unclosed comment", "<!--".repeat(500_000)],
  ] as const;

  for (const [label, html] of payloads) {
    const started = performance.now();
    const extracted = extractReadablePublicTextV1(html, "text/html", 4_000);
    const elapsedMs = performance.now() - started;
    assert.ok(
      elapsedMs < 200,
      `Expected ${label} (2 MB) to finish under 200ms, took ${Math.round(elapsedMs)}ms`,
    );
    assert.equal(typeof extracted.content, "string");
  }
});

test("extracts nested elements inside <div role='main'> without truncating, accepts markdown/xml, and decodes invalid UTF-8 non-fatally", async () => {
  const nestedRoleMainHtml = `<html><body>
    <header>Top Nav</header>
    <div role="main" class="content-wrap">
      <div class="hero"><h1>Full Page Title</h1></div>
      <div class="body">
        <p>First paragraph inside nested div.</p>
        <section><div><p>Second deep paragraph after nested closing tags.</p></div></section>
      </div>
    </div>
    <footer>Site Footer</footer>
  </body></html>`;
  const extracted = extractReadablePublicTextV1(
    nestedRoleMainHtml,
    "text/html",
    10_000,
  );
  assert.equal(
    extracted.content,
    "Full Page Title\nFirst paragraph inside nested div.\nSecond deep paragraph after nested closing tags.",
  );
  assert.equal(extracted.content.includes("Top Nav"), false);
  assert.equal(extracted.content.includes("Site Footer"), false);

  const markdownFetched = await fetchPublicResearchSourceV1(
    {
      limits: { ...limits, maxBytes: 1_024 },
      url: "https://docs.example.com/guide.md",
    },
    {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () =>
        response(["# Guide\n\nMarkdown body text."], {
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
    },
  );
  assert.equal(markdownFetched.contentType, "text/markdown");
  assert.match(markdownFetched.content, /Markdown body text\./);

  const xmlFetched = await fetchPublicResearchSourceV1(
    {
      limits: { ...limits, maxBytes: 1_024 },
      url: "https://feeds.example.com/rss.xml",
    },
    {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () =>
        response(["<feed><title>Updates</title></feed>"], {
          headers: { "content-type": "application/xml; charset=utf-8" },
        }),
    },
  );
  assert.equal(xmlFetched.contentType, "application/xml");
  assert.match(xmlFetched.content, /Updates/);

  // Non-UTF-8 byte sequence (0xff, 0xfe) decodes cleanly with replacement instead of throwing.
  const badUtf8Fetched = await fetchPublicResearchSourceV1(
    {
      limits: { ...limits, maxBytes: 1_024 },
      url: "https://legacy.example.com/latin1.txt",
    },
    {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () => ({
        body: (async function* () {
          yield new Uint8Array([
            0x48, 0x69, 0x20, 0xff, 0x20, 0x74, 0x65, 0x78, 0x74,
          ]);
        })(),
        headers: { "content-type": "text/plain" },
        statusCode: 200,
      }),
    },
  );
  assert.match(badUtf8Fetched.content, /Hi .* text/);
});

test("the pinned socket lookup answers both the single and the list form Node asks for", async (t) => {
  const lookup = pinnedPublicResearchLookupV1({
    address: "93.184.216.34",
    family: 4,
  }) as unknown as (
    hostname: string,
    options: unknown,
    callback: (...args: unknown[]) => void,
  ) => void;
  const listed = await new Promise<unknown[]>((resolve) =>
    lookup("example.com", { all: true, hints: 1024 }, (...args) =>
      resolve(args),
    ),
  );
  assert.deepEqual(listed, [null, [{ address: "93.184.216.34", family: 4 }]]);
  const single = await new Promise<unknown[]>((resolve) =>
    lookup("example.com", { family: 0 }, (...args) => resolve(args)),
  );
  assert.deepEqual(single, [null, "93.184.216.34", 4]);
  // Probe whether the OS sandbox forbids loopback TCP connections before
  // instantiating an HTTPS request socket (Seatbelt triggers synchronous TLSSocket failure).
  const { createServer } = await import("node:net");
  const canBindLoopback = await new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
  if (!canBindLoopback) {
    t.skip("Offline kernel sandbox blocks loopback TCP sockets (EPERM).");
    return;
  }
  // Node's own socket code accepts the list answer: the request gets as far
  // as connecting to the pinned address instead of failing on the lookup.
  const { request } = await import("node:https");
  const failure = await new Promise<NodeJS.ErrnoException>((resolve) => {
    const req = request({
      hostname: "example.com",
      lookup: pinnedPublicResearchLookupV1({ address: "127.0.0.1", family: 4 }),
      port: 1,
      servername: "example.com",
    });
    req.on("error", resolve);
    req.end();
  });
  assert.notEqual(failure.code, "ERR_INVALID_IP_ADDRESS");
});

const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4);

function photoSite(
  pages: Readonly<Record<string, PublicResearchHttpResponseV1>>,
  asked: string[] = [],
) {
  return {
    lookup: async (hostname: string) => [
      {
        address: hostname === "inside.example" ? "10.0.0.5" : "93.184.216.34",
        family: 4 as const,
      },
    ],
    request: async (url: URL) => {
      asked.push(url.href);
      return pages[url.href] ?? response(["gone"], { statusCode: 404 });
    },
  };
}

const page = (head: string) =>
  response([`<html><head>${head}</head><body>x</body></html>`], {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
const picture = (bytes: Uint8Array) => ({
  body: (async function* () {
    yield bytes;
  })(),
  headers: { "content-type": "image/jpeg" },
  statusCode: 200,
});

test("a page's own photo is found and fetched through the same checks", async () => {
  const asked: string[] = [];
  const photo = await fetchPublicPagePhotoV1(
    { url: "https://shop.example/kettle" },
    photoSite(
      {
        "https://cdn.example/kettle.jpg?w=600&h=600": picture(JPEG),
        "https://shop.example/kettle": page(
          `<meta content="/shop-logo.png" property="og:image"><meta property='og:image' content='https://cdn.example/kettle.jpg?w=600&amp;h=600'>`,
        ),
      },
      asked,
    ),
  );
  assert.equal(photo?.contentType, "image/jpeg");
  assert.deepEqual([...(photo?.bytes ?? [])], [...JPEG]);
  assert.deepEqual(asked, [
    "https://shop.example/kettle",
    "https://cdn.example/kettle.jpg?w=600&h=600",
  ]);
});

test("a page cannot use its photo to reach a private address or pass off other files", async () => {
  for (const [image, answer] of [
    ["https://inside.example/a.jpg", picture(JPEG)],
    ["https://127.0.0.1/a.jpg", picture(JPEG)],
    ["https://cdn.example/a.jpg", picture(new TextEncoder().encode("<svg/>"))],
    ["https://cdn.example/b.jpg", picture(new Uint8Array(4 * 1_024 * 1_024))],
  ] as const) {
    const asked: string[] = [];
    const photo = await fetchPublicPagePhotoV1(
      { url: "https://shop.example/kettle" },
      photoSite(
        {
          [image]: answer,
          "https://shop.example/kettle": page(
            `<meta property="og:image" content="${image}">`,
          ),
        },
        asked,
      ),
    );
    assert.equal(photo, undefined, image);
    if (!image.includes("cdn")) assert.equal(asked.length, 1, image);
  }
});

test("a very long page is read only as far as its photo", async () => {
  const filler = "y".repeat(400 * 1_024);
  const photo = await fetchPublicPagePhotoV1(
    { url: "https://shop.example/long" },
    photoSite({
      "https://cdn.example/a.jpg": picture(JPEG),
      "https://shop.example/long": response(
        [
          '<meta property="og:image" content="https://cdn.example/a.jpg">',
          filler,
          filler,
          filler,
        ],
        { headers: { "content-type": "text/html" } },
      ),
    }),
  );
  assert.equal(photo?.contentType, "image/jpeg");
});

test("a shop that turns page readers away still gets the search result's picture", async () => {
  const asked: string[] = [];
  const photo = await fetchPublicPagePhotoV1(
    {
      fallbackPhotoUrl: "https://pictures.example/kettle",
      url: "https://shop.example/kettle",
    },
    photoSite({ "https://pictures.example/kettle": picture(JPEG) }, asked),
  );
  assert.equal(photo?.contentType, "image/jpeg");
  assert.deepEqual(asked, [
    "https://shop.example/kettle",
    "https://pictures.example/kettle",
  ]);
  assert.equal(
    await fetchPublicPagePhotoV1(
      {
        fallbackPhotoUrl: "https://127.0.0.1/kettle",
        url: "https://shop.example/kettle",
      },
      photoSite({ "https://127.0.0.1/kettle": picture(JPEG) }, []),
    ),
    undefined,
  );
});
