/**
 * Which cloud models cost nothing to use. Kept free of imports so the model
 * picker, the phone's list and the privacy rules all share one answer.
 */

/** OpenRouter's own router that picks any free model for each request. */
const OPENROUTER_FREE_ROUTER = "openrouter/free";

/**
 * True for a model OpenRouter serves free: a `:free` variant, or its router
 * that picks between them. The companies running these may keep or train on
 * what is typed.
 */
export function isOpenRouterFreeModelId(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  return id.endsWith(":free") || id === OPENROUTER_FREE_ROUTER;
}

export interface FreeModelInput {
  readonly local?: boolean;
  readonly modelId?: string;
  readonly price?: { readonly input: number; readonly output: number };
  readonly providerId: string;
}

/** True for a cloud model that costs nothing, from any service. */
export function isFreeCloudModel(model: FreeModelInput): boolean {
  if (model.local || !model.modelId) return false;
  if (model.providerId === "teyrin") return model.modelId.endsWith("-free");
  // Answers only with tool calls, so a chat with it would stay blank.
  if (/\/toolcall(?::free)?$/iu.test(model.modelId)) return false;
  return (
    isOpenRouterFreeModelId(model.modelId) ||
    (model.price?.input === 0 && model.price.output === 0)
  );
}

/** Names for OpenRouter's own routers, whose ids say little. */
export const OPENROUTER_ROUTER_LABELS: Readonly<Record<string, string>> = {
  "openrouter/auto": "OpenRouter Auto",
  "openrouter/auto-code": "OpenRouter Auto Code",
  [OPENROUTER_FREE_ROUTER]: "OpenRouter Free",
};

/** Puts those routers first, ahead of hundreds of models in no useful order. */
export function routersFirst<T>(
  models: readonly T[],
  idOf: (model: T) => string,
): readonly T[] {
  const named = (model: T) =>
    Object.hasOwn(OPENROUTER_ROUTER_LABELS, idOf(model));
  if (!models.some(named)) return models;
  return [...models.filter(named), ...models.filter((model) => !named(model))];
}
