import { randomBytes } from "node:crypto";

import type { PlanV1 } from "@teyrin/licensing";

import type { BillingInterval } from "./stripe.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderStaticPage(input: {
  readonly body: string;
  readonly description?: string;
  readonly formAction?: string;
  readonly robotsNoIndex?: boolean;
  readonly title: string;
  readonly cacheControl?: string;
}): Response {
  const nonce = randomBytes(16).toString("base64");
  const html = `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${input.robotsNoIndex ? '<meta name="robots" content="noindex">' : ""}
<title>${escapeHtml(input.title)}</title>
${input.description ? `<meta name="description" content="${escapeHtml(input.description)}">` : ""}
<style nonce="${nonce}">
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0a0e14;color:#e8edf4;font:16px/1.6 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:44rem;margin:8vh auto;padding:0 1.5rem 4rem}
h1{font-size:2rem;line-height:1.2;margin:0 0 .75rem;letter-spacing:-.02em}
h2{font-size:1.2rem;margin:2rem 0 .75rem}
p{color:#b6c0cc;margin:.6rem 0}
.lead{font-size:1.05rem;color:#d6dde6}
.plans{list-style:none;padding:0;margin:1rem 0 0;display:grid;gap:.85rem}
.plan{background:#111722;border:1px solid #222c3c;border-radius:12px;padding:1rem 1.2rem}
.plan strong{color:#f2f5f9}
.plan p{margin:.35rem 0 0;font-size:.95rem}
form{margin-top:1.5rem}
button{padding:.75rem 1.4rem;border:0;border-radius:999px;background:#137ba3;color:#fff;font:inherit;font-weight:600;cursor:pointer}
button:hover,button:focus-visible{background:#168db9}
nav{display:flex;flex-wrap:wrap;gap:.75rem 1.25rem;margin-top:1.75rem;padding-top:1.25rem;border-top:1px solid #1e2736}
a{color:#5ec2e6;text-decoration:none}
a:hover,a:focus-visible{text-decoration:underline}
footer{margin-top:2rem;font-size:.875rem;color:#8c98a8}
</style>
</head>
<body>
<main>
${input.body}
</main>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Cache-Control": input.cacheControl ?? "no-store",
      "Content-Security-Policy": [
        "default-src 'none'",
        `style-src 'nonce-${nonce}'`,
        "base-uri 'none'",
        `form-action ${input.formAction ?? "'none'"}`,
        "frame-ancestors 'none'",
      ].join("; "),
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
    status: 200,
  });
}

/**
 * Confirmation page opened by the desktop app before posting to Stripe
 * Checkout. Contains zero JavaScript and posts only opaque plan/claim metadata.
 */
export function checkoutPage(input: {
  readonly claim: string;
  readonly exp?: string;
  readonly interval?: BillingInterval;
  readonly key?: string;
  readonly plan: PlanV1;
  readonly prev?: string;
  readonly seats: number;
  readonly sig?: string;
}): Response {
  const interval = input.interval ?? "monthly";
  const intervalLabel = interval === "annual" ? " (Yearly)" : "";
  const heading = `Teyrin ${input.plan.name}${intervalLabel}`;
  const seatsNote =
    input.seats > 1
      ? `<p>Seats selected: <strong>${input.seats}</strong>.</p>`
      : "";
  const keyField = input.key
    ? `<input type="hidden" name="key" value="${escapeHtml(input.key)}">`
    : "";
  const prevFields =
    input.prev && input.exp && input.sig
      ? `<input type="hidden" name="prev" value="${escapeHtml(input.prev)}">
  <input type="hidden" name="exp" value="${escapeHtml(input.exp)}">
  <input type="hidden" name="sig" value="${escapeHtml(input.sig)}">`
      : "";
  return renderStaticPage({
    body: `<h1>${escapeHtml(heading)}</h1>
<p class="lead">${escapeHtml(input.plan.summary)}</p>
${seatsNote}
<p>The exact price, any applicable tax and the renewal date are shown on Stripe’s checkout page before you pay. Paid plans are sold through Onelink (Stripe Managed Payments) acting as Merchant of Record on behalf of FIELDRADAR LTD. Subscriptions renew until cancelled, which you can do at any time from Settings → Plans &amp; Usage → Manage billing inside Teyrin.</p>
<form method="POST" action="/subscribe">
  <input type="hidden" name="plan" value="${escapeHtml(input.plan.id)}">
  <input type="hidden" name="interval" value="${escapeHtml(interval)}">
  <input type="hidden" name="seats" value="${input.seats}">
  <input type="hidden" name="claim" value="${escapeHtml(input.claim)}">
  ${prevFields}
  ${keyField}
  <button type="submit">Continue to payment</button>
</form>
<nav aria-label="Legal links">
  <a href="https://teyrin.app/terms">Terms of service</a>
  <a href="https://teyrin.app/refunds">Refund policy</a>
  <a href="https://teyrin.app/privacy">Privacy policy</a>
</nav>`,
    formAction: "'self' https://checkout.stripe.com",
    robotsNoIndex: true,
    title: `Subscribe to ${heading}`,
  });
}

/** Confirmation page for a one-off extra AI credit pack via Stripe Checkout. */
export function topUpCheckoutPage(input: {
  readonly creditUsd: number;
  readonly exp: string;
  readonly sig: string;
  readonly subscriptionId: string;
}): Response {
  const formatted = `$${input.creditUsd.toFixed(2)}`;
  return renderStaticPage({
    body: `<h1>Add extra AI credit</h1>
<p class="lead">One-off £10 top-up (including VAT) adding ${escapeHtml(formatted)} of wholesale zero-retention AI usage.</p>
<p>Unused credit rolls over month to month while you have an active Plus or Pro plan, and waits if your plan pauses or ends. It is never spent automatically: when a monthly or pacing limit is reached, Teyrin asks before drawing from extra credit.</p>
<p>Sold through Onelink (Stripe Managed Payments) acting as Merchant of Record on behalf of FIELDRADAR LTD. The exact price and any applicable tax are shown before you pay.</p>
<form method="POST" action="/top-up">
  <input type="hidden" name="sub" value="${escapeHtml(input.subscriptionId)}">
  <input type="hidden" name="exp" value="${escapeHtml(input.exp)}">
  <input type="hidden" name="sig" value="${escapeHtml(input.sig)}">
  <button type="submit">Buy extra credit</button>
</form>
<nav aria-label="Legal links">
  <a href="https://teyrin.app/terms">Terms of service</a>
  <a href="https://teyrin.app/refunds">Refund policy</a>
  <a href="https://teyrin.app/privacy">Privacy policy</a>
</nav>`,
    formAction: "'self' https://checkout.stripe.com",
    robotsNoIndex: true,
    title: "Add extra AI credit — Teyrin",
  });
}

/** Static landing page returned from Stripe Checkout success or cancel URLs. */
export function checkoutResultPage(input: {
  readonly kind: "cancelled" | "subscription" | "topup";
}): Response {
  if (input.kind === "cancelled") {
    return renderStaticPage({
      body: `<h1>Checkout cancelled</h1>
<p class="lead">No payment was taken. You can close this window and return to Teyrin at any time.</p>
<nav aria-label="Teyrin links">
  <a href="https://teyrin.app/">Home</a>
  <a href="https://teyrin.app/pricing">Pricing</a>
  <a href="mailto:hello@teyrin.app">hello@teyrin.app</a>
</nav>`,
      robotsNoIndex: true,
      title: "Checkout cancelled — Teyrin",
    });
  }
  const heading =
    input.kind === "topup" ? "Extra AI credit added" : "Payment received";
  const detail =
    input.kind === "topup"
      ? "Your extra AI credit will appear in Teyrin shortly. You can close this window and return to Teyrin."
      : "Thank you for subscribing. Return to Teyrin and select Check payment under Settings → Plans & Usage to finish activating this computer.";
  return renderStaticPage({
    body: `<h1>${heading}</h1>
<p class="lead">${detail}</p>
<nav aria-label="Teyrin links">
  <a href="https://teyrin.app/">Home</a>
  <a href="mailto:hello@teyrin.app">hello@teyrin.app</a>
</nav>`,
    robotsNoIndex: true,
    title: `${heading} — Teyrin`,
  });
}

/**
 * Public informational page served at the root of `billing.teyrin.app` (and
 * bare `/subscribe`) over HTTPS with zero scripts or checkout secrets.
 */
export function billingInfoPage(): Response {
  return renderStaticPage({
    body: `<h1>Teyrin — Billing &amp; Subscriptions</h1>
<p class="lead">Teyrin is a desktop AI workspace for macOS, Windows and Linux, provided by FIELDRADAR LTD (registered in England and Wales, company number 17347198).</p>
<p>This domain hosts optional plan checkouts and licence management for the Teyrin desktop application. Paid plans are started from <strong>Settings → Plans &amp; Usage</strong> inside Teyrin.</p>

<h2>Plans and pricing</h2>
<ul class="plans">
  <li class="plan">
    <strong>Personal — Free</strong>
    <p>Complete desktop and companion apps using your own API keys, supported subscriptions or local models, plus an optional zero-retention free starter model (up to 20 calls or $0.03 per UTC day, whichever comes first, subject to shared network and global limits).</p>
  </li>
  <li class="plan">
    <strong>Cloud Sync — £7/month (including VAT)</strong>
    <p>End-to-end encrypted multi-computer sync for chats, projects and custom skills, 30-day automatic daily backups (30 daily restore points + up to 5 separate manual snapshots) and multi-PC phone link on up to three computers, plus the included zero-retention free model (up to 40 calls or $0.05 per UTC day).</p>
  </li>
  <li class="plan">
    <strong>Plus — £12/month (including VAT)</strong>
    <p>Monthly zero-retention AI allowance ($6.50 wholesale) across DeepSeek V4.1 Flash, GLM-5.3 and Kimi K3.1 Pro, plus encrypted Cloud Sync, 30-day automatic daily backups (30 daily + up to 5 manual snapshots) and free overflow (up to 40 calls or $0.05 per UTC day), on up to three computers.</p>
  </li>
  <li class="plan">
    <strong>Pro — £30/month (including VAT)</strong>
    <p>More than three times the monthly Plus allowance ($20 wholesale) across the same zero-retention models, plus encrypted Cloud Sync, 365-day automatic backups (30 daily + 12 monthly restore points + up to 10 separate manual snapshots) and free overflow (up to 40 calls or $0.05 per UTC day), on up to five computers.</p>
  </li>
  <li class="plan">
    <strong>Extra AI Credit — £10 one-off (including VAT)</strong>
    <p>Buys $8 of wholesale zero-retention AI usage for active Plus or Pro subscribers; unused credit rolls over month to month while your plan is active and waits if paused or ended.</p>
  </li>
</ul>

<h2>Payments, tax and support</h2>
<p>Paid plans and Extra AI Credit packs are sold through Onelink (Stripe Managed Payments) acting as Merchant of Record on behalf of FIELDRADAR LTD, handling payments, invoicing, applicable taxes and refunds. Subscriptions can be managed or cancelled at any time from Settings → Plans &amp; Usage → Manage billing inside Teyrin.</p>

<nav aria-label="Teyrin links">
  <a href="https://teyrin.app/">Home</a>
  <a href="https://teyrin.app/pricing">Pricing</a>
  <a href="https://teyrin.app/download">Download</a>
  <a href="https://teyrin.app/terms">Terms of service</a>
  <a href="https://teyrin.app/refunds">Refund policy</a>
  <a href="https://teyrin.app/privacy">Privacy policy</a>
  <a href="mailto:hello@teyrin.app">hello@teyrin.app</a>
</nav>

<footer>© 2026 FIELDRADAR LTD · Registered in England and Wales · Company number 17347198</footer>`,
    cacheControl: "public, max-age=300",
    description:
      "Official billing and subscription service for Teyrin, provided by FIELDRADAR LTD. Plans, pricing, terms and refund information.",
    title: "Teyrin — Billing & Subscriptions",
  });
}
