/**
 * Chooses the short "Recommended" list in the chat model picker. Kept free
 * of renderer globals so the main test suite can exercise it directly.
 */

export interface RecommendableModelOption {
  readonly value: string;
  readonly modelId?: string;
  readonly label: string;
  readonly group?: string;
  readonly local: boolean;
  readonly free?: boolean;
  readonly isDefault?: boolean;
  readonly subscription?: boolean;
  readonly tier?: "fast" | "flagship" | "strong";
}

/** Variants never worth recommending: uncensored and batch-only endpoints. */
const UNRECOMMENDED_MODEL_RE = /\babliterated\b|[:/]batch$/iu;

function recommendationRank(option: RecommendableModelOption): number {
  if (option.subscription) return 0;
  if (option.local) return 1;
  return 2;
}

function pickGroupRepresentative<T extends RecommendableModelOption>(
  items: readonly T[],
): T | undefined {
  const eligible = items.filter(
    (option) =>
      !UNRECOMMENDED_MODEL_RE.test(option.modelId ?? option.label) &&
      // Another service's free models may keep what is typed: a choice to
      // make under "Free", where that is said, not one to suggest.
      !(option.free && !option.subscription),
  );
  if (eligible.length === 0) return undefined;
  const named = eligible.filter(
    (option) => !(option.subscription && option.isDefault),
  );
  const pool = named.length > 0 ? named : eligible;
  return (
    pool.find((option) => !option.subscription && option.isDefault) ??
    pool.find((option) => option.tier === "strong") ??
    pool.find((option) => option.tier === "flagship") ??
    pool[0]
  );
}

/**
 * The short "Recommended" list: one model per provider, with signed-in
 * subscriptions ($0) first, then local models, then metered APIs; never an
 * uncensored or batch-only variant. The current choice is always kept.
 */
export function pickRecommendedModelOptions<T extends RecommendableModelOption>(
  options: readonly T[],
  selectedValue: string,
  max = 6,
): readonly T[] {
  const groups: T[][] = [];
  const byGroup = new Map<string, T[]>();
  for (const option of options) {
    if (!option.group) continue;
    let bucket = byGroup.get(option.group);
    if (!bucket) {
      bucket = [];
      byGroup.set(option.group, bucket);
      groups.push(bucket);
    }
    bucket.push(option);
  }
  const representatives = groups
    .map((items, index) => ({ index, pick: pickGroupRepresentative(items) }))
    .filter(
      (entry): entry is { index: number; pick: T } => entry.pick !== undefined,
    )
    .sort(
      (left, right) =>
        recommendationRank(left.pick) - recommendationRank(right.pick) ||
        left.index - right.index,
    )
    .map((entry) => entry.pick);
  const picks = representatives.slice(0, Math.max(0, max));
  const selected = options.find((option) => option.value === selectedValue);
  if (
    selected?.group &&
    !picks.some((option) => option.value === selected.value)
  ) {
    picks.push(selected);
  }
  return picks;
}
