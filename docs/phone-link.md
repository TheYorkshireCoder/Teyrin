# The hosted phone link

Lets a phone reach its computer from anywhere without Tailscale or another
tunnel. Free, with no account. **Live at `link.teyrin.app` since
24 December 2026, but not yet run on a real phone.** A normal desktop build doesn't show it.

## How it works

The computer and the phone each open a WebSocket to `link.teyrin.app`, which
passes bytes between them. Inside runs ordinary TLS that ends on the two
devices, carrying the same requests as a direct connection.

- **Computer:** `phone-link-identity.ts` makes two keys, kept in
  `secure/phone-link.enc`. One proves that an address belongs to this computer.
  The other is its TLS certificate. `phone-link.ts` keeps the connection open and
  hands each phone connection to `CompanionServerV1`.
- **Phone:** the code it scans carries the certificate's SHA-256. `PhoneLink.kt`
  and `PhoneLink.swift` accept that certificate and no other, and never use the
  link without one.
- **iPhone:** iOS can't be handed a connection, so the app runs a small proxy for
  itself, on the phone, behind a password made each time. Inside it the computer
  is called `computer.internal`. Its real address can't be used: Apple refuses a
  pinned certificate for any name ending `.app`, whatever the app's settings say.
- **Link:** `services/phone-link`, a Cloudflare Worker with one Durable Object
  per computer. It stores a daily count of bytes and messages, and nothing else.
  It also takes reports of bad replies (`POST /v1/reports`) and e-mails them to
  the owner. They are not stored, and hold the reply only if the person adds it.
- **Wire format:** `packages/companion-protocol/src/link.ts`. Change both ends
  and the version text together.

There is no home-made encryption: only TLS, SHA-256 and Ed25519 signatures from
the platform.

## What the link can and can't do

It can see that a computer or phone is connected, their network addresses, when,
and how much they send. It can drop a connection or refuse one. It can't read or
change what passes, or answer as the computer. Someone who learns a computer's
address reaches its pairing check and nothing more; the address is 160 bits of a
key's hash, and pairing still needs a one-time code that locks after five tries.

## Limits

| Limit                        |        Amount |
| ---------------------------- | ------------: |
| Connections to one computer  |            32 |
| Data for one computer, a day |          5 GB |
| Messages for one computer    | 500,000 a day |
| New connections, per address |  120 a minute |

A build larger than 5 GB can't be downloaded this way. Turning the link off cuts
off phones paired through it; turning it on again brings them back.

## Cost

An estimate from
[Cloudflare's prices](https://developers.cloudflare.com/durable-objects/platform/pricing/),
not a measurement: about 13,000 messages a day for a phone that is always
connected, which is about 650 billed requests. The free plan would hold roughly
150 of those. About 1,000 would cost in the region of $20 a month. Measure it
after the first week.

## Tests

- `corepack pnpm --filter @teyrin/phone-link test`: the service in Cloudflare's
  own runtime.
- `apps/desktop/tests-main/phone-link.test.ts`: the desktop end through it.
- `corepack pnpm test:phone-link`: the phone app's own code, the real service
  and the real desktop server together, for Android and, on a Mac, iPhone. Add
  `android` or `ios` to run one. Plain test runs skip it.

Android's own TLS library differs from the one these tests use, so a try on a
real phone, on mobile data, is needed before release. So are sleep and wake, and
moving between Wi-Fi and mobile data.

## Putting it live

1. The owner approves it, signs in to Cloudflare in their own terminal and runs
   `corepack pnpm --filter @teyrin/phone-link run deploy`. That creates
   `link.teyrin.app`. Don't add a wildcard address: phones never look theirs up.
   Then, in `services/phone-link`, `wrangler secret put REPORT_TO` with an address
   verified in Cloudflare Email Routing. Without it, reports are refused.
2. Update `docs/PRIVACY.md` and `site/privacy.html` together, using the text
   below.
3. Build the desktop app with `TEYRIN_PHONE_LINK_URL=https://link.teyrin.app`.
   The address is fixed in the build.
4. Deliver a phone build with `corepack pnpm android:deliver`. Older phone apps
   can't use the link.

Privacy text: "If you turn on 'Connect them privately', your phone and computer
meet through Teyrin's own service, which runs on Cloudflare. What they send is
encrypted between the two, so neither Teyrin nor Cloudflare can read it. The
service sees both network addresses while they are connected, and keeps a daily
count of how much each computer sends, under a random-looking number and not
your name. If you report a reply from your phone, your reason and note are
e-mailed to us, with the reply only if you include it."
