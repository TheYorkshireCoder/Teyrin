/**
 * Teyrin's own places server looks each town up once and shares the answer, so
 * thousands of people do not each ask Wikipedia the same thing. It is a
 * convenience, never a requirement: whenever it cannot help, the question goes
 * to Wikipedia directly, exactly as before.
 */
export const PLACES_SERVICE_URL = "https://places.teyrin.app";
const SERVICE_TIMEOUT_MS = 1_500;
const LEAVE_ALONE_MS = 10 * 60_000;
const MAX_LEAVE_ALONE_MS = 60 * 60_000;
const WIKIPEDIA_HOST = /^([a-z]{2,3})\.wikipedia\.org$/u;
const USER_AGENT = "TeyrinDesktop/1.0 (+https://teyrin.app)";

let service: string | undefined;
let quietUntil = 0;

/** Off until the app switches it on, so tests never reach the internet. */
export function usePlacesServiceV1(address: string | undefined): void {
  service = address?.replace(/\/+$/u, "");
  quietUntil = 0;
}

/** A developer may point the app at a server on this computer, nowhere else. */
export function placesServiceAddressV1(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const chosen = environment["TEYRIN_PLACES_URL"]?.trim();
  return chosen && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/u.test(chosen)
    ? chosen
    : PLACES_SERVICE_URL;
}

export async function askPlacesServiceV1(
  path: string,
  options: {
    readonly fetchImplementation: typeof fetch;
    readonly now?: () => number;
    readonly signal?: AbortSignal | undefined;
    readonly timeoutMs?: number;
  },
): Promise<Response | undefined> {
  const now = options.now ?? Date.now;
  if (!service || now() < quietUntil) return undefined;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? SERVICE_TIMEOUT_MS);
  try {
    const response = await options.fetchImplementation(`${service}${path}`, {
      headers: { "user-agent": USER_AGENT },
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout,
    });
    if (response.ok) return response;
    if (response.status === 429 || response.status >= 500) {
      const wait = Number(response.headers.get("retry-after")) * 1_000;
      quietUntil =
        now() + Math.min(wait > 0 ? wait : LEAVE_ALONE_MS, MAX_LEAVE_ALONE_MS);
    }
  } catch {
    // Stopped by the person, rather than a server that is not there.
    if (!options.signal?.aborted) quietUntil = now() + LEAVE_ALONE_MS;
  }
  return undefined;
}

/** Tries the shared server first for questions to Wikipedia. */
export function withPlacesServiceV1(
  fetchImplementation: typeof fetch,
): typeof fetch {
  return (async (input, init) => {
    if (service) {
      const url = new URL(input instanceof Request ? input.url : input);
      const language = WIKIPEDIA_HOST.exec(url.hostname)?.[1];
      if (language && url.pathname === "/w/api.php") {
        const shared = await askPlacesServiceV1(
          `/v1/wikipedia/${language}${url.search}`,
          { fetchImplementation, signal: init?.signal ?? undefined },
        );
        if (shared) return shared;
      }
    }
    return fetchImplementation(input, init);
  }) as typeof fetch;
}
