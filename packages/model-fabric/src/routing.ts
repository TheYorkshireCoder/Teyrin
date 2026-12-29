import type { ModelEvent, ModelRequest } from "@teyrin/contracts";

import type {
  ProviderAdapter,
  ProviderCredentials,
  ProviderInvocationOptionsV1,
} from "./openai-compatible.js";
import { normaliseProviderError } from "./redaction.js";

export interface RoutedProvider {
  readonly credentials: ProviderCredentials;
  readonly provider: ProviderAdapter;
}

export async function* streamWithFallback(
  routes: readonly RoutedProvider[],
  request: ModelRequest,
  maxRetriesPerRoute = 1,
  options?: ProviderInvocationOptionsV1,
): AsyncGenerator<ModelEvent> {
  if (routes.length === 0)
    throw new TypeError("At least one provider route is required.");

  for (const route of routes) {
    for (let attempt = 0; attempt <= maxRetriesPerRoute; attempt += 1) {
      try {
        yield* options !== undefined
          ? route.provider.stream(request, route.credentials, options)
          : route.provider.stream(request, route.credentials);
        return;
      } catch (error) {
        const normalised = normaliseProviderError(
          error,
          route.credentials.apiKey,
        );
        yield {
          error: normalised,
          occurredAt: new Date().toISOString(),
          requestId: request.id,
          type: "response.failed",
        };
        if (!normalised.retryable) break;
      }
    }
  }
}
