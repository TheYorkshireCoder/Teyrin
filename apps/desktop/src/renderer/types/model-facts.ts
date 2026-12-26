/** What a person needs to choose a model: how good, what it costs, where it goes. */

export interface ModelFactsInput {
  readonly value: string;
  readonly routeId?: string;
  readonly group?: string;
  readonly local: boolean;
  readonly provider: string;
  readonly freePlanModel?: boolean;
  readonly subscription?: boolean;
  readonly tier?: "fast" | "flagship" | "strong";
  readonly price?: { readonly input: number; readonly output: number };
}

export interface ModelFacts {
  readonly cost?: string;
  readonly privacy?: string;
  readonly speed: string;
}

const AUTO_FACTS: Readonly<
  Record<
    string,
    { readonly cost: string; readonly privacy: string; readonly speed: string }
  >
> = {
  auto: {
    cost: "Varies by chosen route",
    privacy: "Follows your privacy setting",
    speed: "Picks a suitable model for each message",
  },
  "auto:balanced": {
    cost: "Plan or pay as you go",
    privacy: "Follows your privacy setting",
    speed: "A good model at a fair price",
  },
  "auto:custom": {
    cost: "Per your team setup",
    privacy: "Follows your privacy setting",
    speed: "The team you set up in Settings",
  },
  "auto:economy": {
    cost: "Lowest cost route",
    privacy: "Follows your privacy setting",
    speed: "The cheapest model that does the job",
  },
  "auto:local": {
    cost: "Free",
    privacy: "Stays on this computer",
    speed: "Nothing leaves this computer",
  },
  "auto:maximum": {
    cost: "Higher cost flagship",
    privacy: "Follows your privacy setting",
    speed: "The strongest models; slower and dearer",
  },
};

const SPEED = {
  fast: "Quick",
  flagship: "Most capable",
  strong: "All-rounder",
} as const;

function dollars(amount: number): string {
  if (amount === 0) return "$0";
  return `$${amount >= 100 ? Math.round(amount) : Number(amount.toPrecision(2))}`;
}

export function modelFacts(option: ModelFactsInput): ModelFacts {
  const auto = AUTO_FACTS[option.value];
  if (auto) return auto;
  const { price } = option;
  return {
    cost: option.local
      ? "Free"
      : option.freePlanModel
        ? "Included free"
        : option.subscription
          ? "In your plan"
          : price
            ? price.input === 0 && price.output === 0
              ? "Free"
              : `${dollars(price.input)} in, ${dollars(price.output)} out per 1M tokens`
            : "Pay as you go",
    privacy: option.local
      ? "Stays on this computer"
      : option.routeId === "teyrin"
        ? "Teyrin (zero retention)"
        : `Sent to ${option.group ?? option.provider}`,
    speed: option.tier ? SPEED[option.tier] : "All-rounder",
  };
}
