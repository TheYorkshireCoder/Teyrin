/**
 * Upstream zero-retention model suppliers for Teyrin's hosted plans.
 *
 * Only the ones named in MODEL_SUPPLIERS are used: each has to have agreed to
 * its models being sold on. The first is asked first, and the others take over
 * when it can't answer. Alone, it is asked once more before giving up.
 */

export type SupplierKind = "cloudflare" | "deepinfra" | "fireworks";

export interface SupplierPrice {
  /** US dollars per million tokens (also millionths of a dollar per token). */
  readonly cached: number;
  readonly input: number;
  readonly output: number;
}

export interface SupplierRoute {
  readonly price: SupplierPrice;
  readonly supplier: SupplierKind;
  readonly upstream: string;
}

/** Cloudflare Workers AI binding interface. */
export interface ModelSupplier {
  run(
    model: string,
    input: Record<string, unknown>,
    options: {
      readonly extraHeaders: Record<string, string>;
      readonly returnRawResponse: true;
    },
  ): Promise<Response>;
}

export interface HttpSupplierConfig {
  readonly apiKey: string;
  readonly baseUrl?: string;
}

export interface UpstreamSuppliers {
  readonly cloudflare?: ModelSupplier;
  readonly deepinfra?: HttpSupplierConfig;
  readonly fireworks?: HttpSupplierConfig;
  readonly order?: readonly SupplierKind[];
  readonly preferred?: SupplierKind;
}

export class SupplierRedirectError extends Error {}

class SupplierNotConfiguredError extends Error {}

const DEFAULT_FIREWORKS_URL =
  "https://api.fireworks.ai/inference/v1/chat/completions";
const DEFAULT_DEEPINFRA_URL =
  "https://api.deepinfra.com/v1/openai/chat/completions";
const DEFAULT_ORDER: readonly SupplierKind[] = [
  "fireworks",
  "deepinfra",
  "cloudflare",
];
const RETRY_AFTER_MS = 750;
/** Longest to wait for a supplier to begin answering, not to finish. */
export const SUPPLIER_START_TIMEOUT_MS = 45_000;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export function isSupplierKind(value: string): value is SupplierKind {
  return (DEFAULT_ORDER as readonly string[]).includes(value);
}

export function isSupplierConfigured(
  suppliers: UpstreamSuppliers,
  kind: SupplierKind,
): boolean {
  if (kind === "cloudflare") return Boolean(suppliers.cloudflare);
  if (kind === "fireworks") return Boolean(suppliers.fireworks?.apiKey);
  return Boolean(suppliers.deepinfra?.apiKey);
}

export function orderRoutes(
  routes: readonly SupplierRoute[],
  suppliers: UpstreamSuppliers,
): readonly SupplierRoute[] {
  const rank = (kind: SupplierKind): number => {
    if (suppliers.order && suppliers.order.length > 0) {
      const index = suppliers.order.indexOf(kind);
      return index >= 0 ? index : suppliers.order.length + 1;
    }
    if (suppliers.preferred === kind) return -1;
    const index = DEFAULT_ORDER.indexOf(kind);
    return index >= 0 ? index : DEFAULT_ORDER.length;
  };
  return routes
    .filter((route) => isSupplierConfigured(suppliers, route.supplier))
    .sort((left, right) => rank(left.supplier) - rank(right.supplier));
}

export class SupplierTimeoutError extends Error {
  public override readonly name = "SupplierTimeoutError";
}

/** Gives up on a supplier that never starts; a started stream is left alone. */
async function startWithin(
  supplier: SupplierKind,
  timeoutMs: number,
  start: (signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      start(controller.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new SupplierTimeoutError(`Supplier ${supplier} timed out.`));
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function callRoute(
  route: SupplierRoute,
  input: Record<string, unknown>,
  sessionHash: string,
  suppliers: UpstreamSuppliers,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<Response> {
  if (route.supplier === "cloudflare") {
    if (!suppliers.cloudflare) {
      throw new SupplierNotConfiguredError(
        "Cloudflare Workers AI supplier is not configured.",
      );
    }
    const { cloudflare } = suppliers;
    return startWithin(route.supplier, timeoutMs, () =>
      cloudflare.run(route.upstream, input, {
        extraHeaders: { "x-session-affinity": sessionHash },
        returnRawResponse: true,
      }),
    );
  }

  const config =
    route.supplier === "fireworks" ? suppliers.fireworks : suppliers.deepinfra;
  if (!config?.apiKey) {
    throw new SupplierNotConfiguredError(
      `Supplier ${route.supplier} is not configured.`,
    );
  }
  const url =
    config.baseUrl ??
    (route.supplier === "fireworks"
      ? DEFAULT_FIREWORKS_URL
      : DEFAULT_DEEPINFRA_URL);
  const body: Record<string, unknown> = {
    ...input,
    model: route.upstream,
    user: sessionHash,
    ...(route.supplier === "fireworks" || route.supplier === "deepinfra"
      ? { prompt_cache_key: sessionHash }
      : {}),
  };
  const response = await startWithin(route.supplier, timeoutMs, (signal) =>
    fetcher(url, {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      redirect: "manual",
      signal,
    }),
  );
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new SupplierRedirectError(
      `Supplier ${route.supplier} returned a redirect (${response.status}).`,
    );
  }
  return response;
}

export interface FailoverResult {
  readonly response: Response;
  readonly route: SupplierRoute;
}

/**
 * Dispatches across configured zero-retention suppliers in priority order,
 * failing over automatically before streaming starts on network errors or
 * transient upstream overload/errors.
 */
export async function runWithFailover(
  routes: readonly SupplierRoute[],
  input: Record<string, unknown>,
  sessionHash: string,
  suppliers: UpstreamSuppliers,
  fetcher: typeof fetch,
  timeoutMs = SUPPLIER_START_TIMEOUT_MS,
): Promise<FailoverResult> {
  const ordered = orderRoutes(routes, suppliers);
  if (ordered.length === 0) {
    throw new Error("No model suppliers are configured.");
  }

  // Single-supplier deployments get at most one retry (2 total dispatches)
  // across any mix of retryable HTTP statuses and transient transport errors.
  const singleSupplier = ordered.length === 1;
  const maxAttempts = singleSupplier ? 2 : ordered.length;
  let lastResult: FailoverResult | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const route = singleSupplier ? ordered[0]! : ordered[attempt]!;
    const hasNext = attempt < maxAttempts - 1;
    try {
      const response = await callRoute(
        route,
        input,
        sessionHash,
        suppliers,
        fetcher,
        timeoutMs,
      );
      if (response.ok && response.body) {
        return { response, route };
      }
      lastResult = { response, route };
      if (!hasNext || !RETRYABLE_STATUSES.has(response.status)) {
        return lastResult;
      }
      await response.body?.cancel().catch(() => undefined);
      if (singleSupplier) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
      }
    } catch (error) {
      lastError = error;
      if (
        !hasNext ||
        error instanceof SupplierRedirectError ||
        error instanceof SupplierNotConfiguredError ||
        // Asking the same silent supplier again would double the wait.
        (singleSupplier && error instanceof SupplierTimeoutError)
      ) {
        if (
          !singleSupplier &&
          lastResult &&
          !(error instanceof SupplierRedirectError)
        ) {
          return lastResult;
        }
        throw error;
      }
      if (singleSupplier) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
      }
    }
  }
  if (lastResult) return lastResult;
  throw lastError ?? new Error("No model suppliers answered.");
}
