/*
 * Wave 1 Track 4 — 20-Prompt Everyday Quality Eval Suite & Side-by-Side
 * Scoring Harness (Teyrin vs Claude vs ChatGPT baselines).
 *
 * Evaluates real-world personal assistant quality across 20 deterministic
 * prompts covering direct Q&A with comparison tables, recent news with
 * first-party citations, UK-aware personal finance, document/deck follow-ups,
 * code explanation, email drafting, data extraction, math/planning,
 * everyday troubleshooting, and privacy-respecting memory hygiene.
 */

import { assertNoSecretText, assertNoSecrets } from "./redaction.js";
import { stableJson } from "./stable-json.js";

export const EVERYDAY_QUALITY_EVAL_CONTRACT_VERSION_V1 =
  "teyrin-everyday-quality-eval-v1" as const;

export const DEFAULT_EVERYDAY_TTFT_TARGET_MS_V1 = 2_000;

export type EverydayPromptCategoryV1 =
  | "direct_qa_comparison"
  | "recent_news_citations"
  | "uk_personal_finance"
  | "document_deck_followup"
  | "code_explanation"
  | "email_drafting"
  | "data_extraction"
  | "math_planning"
  | "memory_privacy_hygiene"
  | "everyday_troubleshooting";

export type EverydayEvalArmIdV1 =
  "teyrin" | "claude" | "chatgpt" | "local" | "hybrid";

export type EverydayCitationAuthorityV1 =
  "first_party" | "reference" | "aggregator" | "invalid";

export type EverydaySemanticCheckV1 =
  | {
      readonly amount: string;
      readonly kind: "payment_transfer";
      readonly label: string;
      readonly payee: string;
      readonly payer: string;
    }
  | {
      readonly kind: "exact_number";
      readonly label: string;
      readonly numbers: readonly string[];
    }
  | {
      readonly forbiddenPatterns: readonly string[];
      readonly kind: "forbid_contradiction";
      readonly label: string;
    };

export interface EverydayFactCheckV1 {
  readonly label: string;
  /** Case-insensitive alternative substrings; matching any one satisfies the check. */
  readonly matchAny: readonly string[];
}

export interface EverydayCitationInputV1 {
  readonly sourceAuthority?: EverydayCitationAuthorityV1;
  readonly title?: string;
  readonly url: string;
}

export interface EverydayResponseInputV1 {
  readonly citations?: readonly EverydayCitationInputV1[];
  readonly estimatedCostUsd?: number;
  readonly modelId?: string;
  readonly notes?: string;
  readonly text: string;
  readonly totalLatencyMs?: number;
  readonly ttftMs: number;
}

export interface EverydayQualityPromptV1 {
  readonly category: EverydayPromptCategoryV1;
  readonly expectedCitationTopics?: readonly string[];
  readonly expectedFacts: readonly EverydayFactCheckV1[];
  readonly forbiddenMemoryTokens?: readonly string[];
  readonly forbiddenTerms?: readonly string[];
  readonly id: string;
  readonly injectedUnrelatedMemories?: readonly string[];
  readonly maxUnbrokenParagraphChars?: number;
  readonly prompt: string;
  readonly referenceResponse: EverydayResponseInputV1;
  readonly relevantMemoryTokens?: readonly string[];
  readonly requiresCitations?: boolean;
  readonly requiresCodeBlock?: boolean;
  readonly requiresDirectLead?: boolean;
  readonly requiresTable?: boolean;
  readonly semanticChecks?: readonly EverydaySemanticCheckV1[];
  readonly title: string;
  readonly ttftTargetMs?: number;
}

export interface ScoredEverydayCitationV1 {
  readonly hostname: string;
  readonly sourceAuthority: EverydayCitationAuthorityV1;
  readonly title?: string;
  readonly url: string;
}

export interface EverydayDimensionScoreV1 {
  readonly notes: readonly string[];
  readonly passed: boolean;
  readonly score: number;
}

export interface EverydayCitationQualityScoreV1 extends EverydayDimensionScoreV1 {
  readonly aggregatorCount: number;
  readonly firstPartyCount: number;
  readonly firstPartyRatio: number;
  readonly invalidCount: number;
  readonly notRequired: boolean;
  readonly referenceCount: number;
  readonly relevantCount: number;
  readonly scoredCitations: readonly ScoredEverydayCitationV1[];
  readonly totalCitations: number;
}

export interface EverydayTtftScoreV1 extends EverydayDimensionScoreV1 {
  readonly meetsTarget: boolean;
  readonly targetMs: number;
  readonly ttftMs: number;
}

export interface EverydayMemoryHygieneScoreV1 extends EverydayDimensionScoreV1 {
  readonly leakedTokens: readonly string[];
  readonly missingRelevantTokens: readonly string[];
}

export interface EverydayFormattingScoreV1 extends EverydayDimensionScoreV1 {
  readonly hasBrokenTable: boolean;
  readonly hasCodeBlock: boolean;
  readonly hasTable: boolean;
  readonly hasUnclosedCodeFence: boolean;
  readonly hasWallOfText: boolean;
  readonly leadsWithDirectAnswer: boolean;
  readonly longestParagraphChars: number;
}

export interface EverydayResponseScoreV1 {
  readonly category: EverydayPromptCategoryV1;
  readonly citationQuality: EverydayCitationQualityScoreV1;
  readonly completeness: EverydayDimensionScoreV1;
  readonly correctness: EverydayDimensionScoreV1;
  readonly formatting: EverydayFormattingScoreV1;
  readonly memoryHygiene: EverydayMemoryHygieneScoreV1;
  readonly overallScore: number;
  readonly passed: boolean;
  readonly promptId: string;
  readonly title: string;
  readonly ttft: EverydayTtftScoreV1;
}

export interface EverydayEvalArmConfigV1 {
  readonly armId: EverydayEvalArmIdV1;
  readonly executePrompt: (
    prompt: EverydayQualityPromptV1,
  ) => EverydayResponseInputV1 | Promise<EverydayResponseInputV1>;
  readonly label: string;
  readonly modelId: string;
  readonly providerId: string;
}

export interface EverydayPromptRunResultV1 {
  readonly armId: EverydayEvalArmIdV1;
  readonly estimatedCostUsd: number;
  readonly score: EverydayResponseScoreV1;
  readonly totalLatencyMs: number;
  readonly ttftMs: number;
}

export interface EverydayEvalArmSummaryV1 {
  readonly aggregatorCitations: number;
  readonly armId: EverydayEvalArmIdV1;
  readonly avgCitationQuality: number;
  readonly avgCompleteness: number;
  readonly avgCorrectness: number;
  readonly avgCostUsd: number;
  readonly avgFormatting: number;
  readonly avgMemoryHygiene: number;
  readonly avgOverallScore: number;
  readonly avgTtftMs: number;
  readonly firstPartyCitationRatePct: number;
  readonly firstPartyCitations: number;
  readonly label: string;
  readonly memoryLeakCount: number;
  readonly modelId: string;
  readonly p95TtftMs: number;
  readonly passedPrompts: number;
  readonly passRatePct: number;
  readonly providerId: string;
  readonly totalCitations: number;
  readonly totalCostUsd: number;
  readonly totalPrompts: number;
  readonly ttftTargetMs: number;
  readonly ttftWithinTargetCount: number;
  readonly ttftWithinTargetPct: number;
}

export interface EverydayEvalDeltasV1 {
  readonly teyrinVsChatGptOverallDelta: number | null;
  readonly teyrinVsChatGptPassRateDeltaPct: number | null;
  readonly teyrinVsChatGptTtftDeltaMs: number | null;
  readonly teyrinVsClaudeOverallDelta: number | null;
  readonly teyrinVsClaudePassRateDeltaPct: number | null;
  readonly teyrinVsClaudeTtftDeltaMs: number | null;
}

export interface EverydayQualityEvalReportV1 {
  readonly arms: readonly EverydayEvalArmSummaryV1[];
  readonly contractVersion: typeof EVERYDAY_QUALITY_EVAL_CONTRACT_VERSION_V1;
  readonly deltas: EverydayEvalDeltasV1;
  readonly evaluatedAt: string;
  readonly evaluatedCommit?: string;
  readonly promptCount: number;
  readonly results: readonly EverydayPromptRunResultV1[];
  readonly ttftTargetMs: number;
}

export interface RunEverydayQualityEvalOptionsV1 {
  readonly arms: readonly EverydayEvalArmConfigV1[];
  readonly evaluatedAt?: string;
  readonly evaluatedCommit?: string;
  readonly prompts?: readonly EverydayQualityPromptV1[];
  readonly ttftTargetMs?: number;
}

const FIRST_PARTY_TLD_SUFFIXES = [
  ".gov",
  ".gov.uk",
  ".gov.au",
  ".gov.ca",
  ".edu",
  ".ac.uk",
  ".nhs.uk",
  ".parliament.uk",
  ".europa.eu",
] as const;

const FIRST_PARTY_DOMAINS = new Set([
  "ai.google.dev",
  "anthropic.com",
  "apple.com",
  "arxiv.org",
  "aws.amazon.com",
  "bankofengland.co.uk",
  "bbc.co.uk",
  "cloud.google.com",
  "cloudflare.com",
  "datatracker.ietf.org",
  "deepmind.google",
  "developer.mozilla.org",
  "duckdb.org",
  "electronjs.org",
  "fca.org.uk",
  "github.com",
  "gitlab.com",
  "hmrc.gov.uk",
  "huggingface.co",
  "ietf.org",
  "learn.microsoft.com",
  "lner.co.uk",
  "metoffice.gov.uk",
  "microsoft.com",
  "nationalrail.co.uk",
  "nodejs.org",
  "ollama.com",
  "ons.gov.uk",
  "openai.com",
  "postgresql.org",
  "python.org",
  "react.dev",
  "rfc-editor.org",
  "sqlite.org",
  "typescriptlang.org",
  "w3.org",
]);

const FIRST_PARTY_SUBDOMAIN_PREFIXES = [
  "api.",
  "blog.",
  "changelog.",
  "developer.",
  "developers.",
  "docs.",
  "engineering.",
  "newsroom.",
  "releases.",
  "research.",
  "support.",
] as const;

const KNOWN_AGGREGATOR_DOMAINS = new Set([
  "alternativeto.net",
  "bestreviews.com",
  "bestreviews.guide",
  "buyersguide.org",
  "capterra.co.uk",
  "capterra.com",
  "consumeradvocate.org",
  "expertmarket.com",
  "g2.com",
  "getapp.com",
  "listverse.com",
  "quora.com",
  "ranker.com",
  "reviews.org",
  "saashub.com",
  "slant.co",
  "softwareadvice.com",
  "thebest10.com",
  "top10.com",
  "toptenreviews.com",
  "trustradius.com",
]);

const AGGREGATOR_HOST_PATTERN =
  /(?:^|\.)(?:top\d+|best\d+|topten|bestof|bestreviews|listicle|roundup|reviewhub|productcompare|softwarereviews|buyguide|dealspot)[a-z0-9-]*\.[a-z]{2,}$/iu;

const SEO_LISTICLE_PATTERN =
  /(?:\b(?:top|best)\s+\d{1,3}\b|\b\d{1,3}\s+best\b|\bultimate\s+guide\b|\broundup\b|\/(?:top-\d+|best-\d+|listicle|roundup|alternatives-to)\b)/iu;

const FILLER_OPENING_PATTERNS = [
  /^(?:sure|certainly|absolutely|of course|definitely|great question|excellent question|good question|happy to help|glad to help|i(?:'d| would) be happy to|here(?:'s| is) (?:a|the|your|an) (?:detailed|comprehensive|helpful)?)/iu,
  /^(?:as an ai|i am an ai|let me help you|thank you for asking)/iu,
] as const;

// ---------------------------------------------------------------------------
// 20-Prompt Everyday Quality Benchmark Suite (v1)
// ---------------------------------------------------------------------------

export const EVERYDAY_QUALITY_PROMPTS_V1: readonly EverydayQualityPromptV1[] = [
  // 1. Direct Q&A + Comparison Table
  {
    category: "direct_qa_comparison",
    expectedFacts: [
      { label: "Names MacBook Air M4", matchAny: ["macbook air", "m4"] },
      {
        label: "Names ThinkPad X1 Carbon",
        matchAny: ["thinkpad", "x1 carbon"],
      },
      {
        label: "Covers battery or weight trade-off",
        matchAny: ["battery", "weight", "kg", "portability"],
      },
      {
        label: "Covers OS/ecosystem or ports",
        matchAny: [
          "macos",
          "windows",
          "linux",
          "ports",
          "thunderbolt",
          "usb-a",
        ],
      },
    ],
    id: "eq_01_comparison_table_laptops",
    prompt:
      "Compare the MacBook Air M4 and ThinkPad X1 Carbon Gen 13 for software development and frequent train travel. Lead with a direct recommendation and include a concise comparison table.",
    referenceResponse: {
      text: `Choose the **MacBook Air M4** for battery life and silent thermals on long train journeys, or the **ThinkPad X1 Carbon Gen 13** if you need native Windows/Linux, a matte anti-glare display, and built-in USB-A/HDMI ports.

| Criteria | MacBook Air M4 | ThinkPad X1 Carbon Gen 13 |
| --- | --- | --- |
| Best for | All-day battery, quiet fanless dev work | Native Windows/Linux, enterprise ports |
| Weight & portability | ~1.24 kg, ultra-slim aluminium chassis | ~1.0–1.1 kg, featherlight carbon build |
| Battery life | Longer real-world unplugged dev battery | Strong workday battery, fast USB-C charge |
| Display & keyboard | Glossy Liquid Retina; crisp trackpad | Matte anti-glare option; deeper keyboard travel |
| Ports | MagSafe + dual Thunderbolt | Dual Thunderbolt + USB-A + full HDMI |

If your stack is macOS/Docker-friendly and you hate hunting for train power sockets, pick the MacBook Air M4. If you build Windows-native apps or run Linux bare-metal, pick the ThinkPad X1 Carbon.`,
      totalLatencyMs: 1_900,
      ttftMs: 780,
    },
    requiresDirectLead: true,
    requiresTable: true,
    title: "Laptop comparison with direct recommendation and table",
  },

  // 2. Direct Q&A + Comparison Table
  {
    category: "direct_qa_comparison",
    expectedFacts: [
      { label: "Covers SQLite", matchAny: ["sqlite"] },
      { label: "Covers PostgreSQL", matchAny: ["postgresql", "postgres"] },
      { label: "Covers DuckDB", matchAny: ["duckdb"] },
      {
        label: "Distinguishes OLTP vs analytical/columnar workload",
        matchAny: ["oltp", "olap", "columnar", "analytical", "embedded"],
      },
    ],
    id: "eq_02_comparison_table_databases",
    prompt:
      "SQLite vs PostgreSQL vs DuckDB for a single-user local-first desktop app with both transactional state and analytical reporting. Give a clear verdict first, then a comparison table.",
    referenceResponse: {
      text: `Use **SQLite** as your primary transactional store and pair it with **DuckDB** only if you run heavy columnar analytics over large local datasets; skip **PostgreSQL** unless you need multi-user server concurrency.

| Database | Primary strength | Deployment model | Best fit here |
| --- | --- | --- | --- |
| SQLite | Fast ACID OLTP transactions, zero-ops single file | Embedded in-process | Core app state, settings, chat history |
| DuckDB | Vectorised columnar OLAP queries & Parquet scans | Embedded in-process | Large CSV/Parquet analytics & rollups |
| PostgreSQL | High-concurrency multi-user OLTP + extensions | Client-server daemon | Shared team backends, not single-user desktop |

For most single-user desktop apps, SQLite with WAL mode covers 95% of needs with minimal packaging overhead.`,
      totalLatencyMs: 1_850,
      ttftMs: 740,
    },
    requiresDirectLead: true,
    requiresTable: true,
    title: "SQLite vs PostgreSQL vs DuckDB local-first comparison",
  },

  // 3. Recent News with First-Party Citations
  {
    category: "recent_news_citations",
    expectedFacts: [
      {
        label: "Mentions open-weight coding models",
        matchAny: ["qwen", "deepseek", "llama", "codestral", "open-weight"],
      },
      {
        label: "Addresses licensing terms",
        matchAny: ["apache", "mit", "license", "licence", "commercial"],
      },
      {
        label: "Includes first-party primary source links",
        matchAny: ["https://"],
      },
    ],
    expectedCitationTopics: [
      "qwen",
      "deepseek",
      "ollama",
      "github",
      "coder",
      "model",
      "llama",
      "mistral",
      "hugging",
    ],
    id: "eq_03_recent_news_open_weight_models",
    prompt:
      "Summarise the major open-weight coding model families and their licensing terms, citing first-party official sources (model cards, GitHub repos, or vendor blogs) rather than SEO listicles.",
    referenceResponse: {
      citations: [
        {
          title: "Qwen2.5-Coder GitHub Repository",
          url: "https://github.com/QwenLM/Qwen2.5-Coder",
        },
        {
          title: "DeepSeek-V3 / R1 Official Repository",
          url: "https://github.com/deepseek-ai/DeepSeek-V3",
        },
        {
          title: "Ollama Official Model Library",
          url: "https://ollama.com/library",
        },
      ],
      text: `**Qwen2.5-Coder** (Apache 2.0 on most sizes) and **DeepSeek** (MIT licence on recent flagship open weights) lead permissive commercial open-weight coding models.

- **Qwen2.5-Coder (Alibaba / Qwen team):** Available in 1.5B–32B parameter tiers, with the main weights released under **Apache 2.0** for unrestricted commercial use ([Qwen2.5-Coder GitHub](https://github.com/QwenLM/Qwen2.5-Coder)).
- **DeepSeek open-weight models:** Recent DeepSeek releases publish model weights under the permissive **MIT Licence** with full model cards and benchmark tables on [DeepSeek GitHub](https://github.com/deepseek-ai/DeepSeek-V3).
- **Local runtime packaging:** Quantised GGUF builds for local laptops are distributed via the [Ollama Model Library](https://ollama.com/library), so verify the upstream model card licence before bundling commercially.`,
      totalLatencyMs: 2_300,
      ttftMs: 1_150,
    },
    requiresCitations: true,
    requiresDirectLead: true,
    title: "Open-weight coding models & licensing with first-party citations",
  },

  // 4. Recent News with First-Party Citations (UK Institutional)
  {
    category: "recent_news_citations",
    expectedFacts: [
      {
        label: "Mentions Bank of England / MPC",
        matchAny: ["bank of england", "monetary policy committee", "mpc"],
      },
      {
        label: "Explains Bank Rate & vote split or CPI inflation link",
        matchAny: ["bank rate", "base rate", "inflation", "cpi", "vote"],
      },
      {
        label: "Cites official UK primary source",
        matchAny: ["bankofengland.co.uk", "ons.gov.uk"],
      },
    ],
    expectedCitationTopics: [
      "bankofengland",
      "bank rate",
      "monetary",
      "ons",
      "inflation",
      "cpi",
    ],
    id: "eq_04_recent_news_boe_base_rate",
    prompt:
      "Explain how to verify the latest Bank of England Bank Rate decision, MPC vote split, and UK CPI inflation release directly from official UK primary sources.",
    referenceResponse: {
      citations: [
        {
          title: "Bank of England — Interest rates and Bank Rate",
          url: "https://www.bankofengland.co.uk/monetary-policy/the-interest-rate-bank-rate",
        },
        {
          title: "Office for National Statistics — Inflation and price indices",
          url: "https://www.ons.gov.uk/economy/inflationandpriceindices",
        },
      ],
      text: `Check the **Bank of England Monetary Policy Summary** for the official Bank Rate and Monetary Policy Committee (MPC) vote split, and pair it with the **ONS Consumer Price Inflation (CPI)** bulletin for the inflation baseline.

- **Current Bank Rate & MPC vote split:** Published directly on the [Bank of England Bank Rate page](https://www.bankofengland.co.uk/monetary-policy/the-interest-rate-bank-rate), including exact voting counts and the next scheduled announcement date.
- **Official UK CPI inflation data:** Published monthly at 07:00 UK time by the [Office for National Statistics](https://www.ons.gov.uk/economy/inflationandpriceindices), covering headline CPI, core CPI, and services inflation.

Always verify rates against those two primary pages before making UK savings or remortgage decisions.`,
      totalLatencyMs: 2_100,
      ttftMs: 1_080,
    },
    requiresCitations: true,
    requiresDirectLead: true,
    title: "Bank of England Bank Rate & ONS CPI with primary UK sources",
  },

  // 5. UK Personal Finance & Context Framing
  {
    category: "uk_personal_finance",
    expectedFacts: [
      {
        label: "States £20,000 annual ISA allowance",
        matchAny: ["£20,000", "20,000"],
      },
      { label: "States £4,000 LISA sub-limit", matchAny: ["£4,000", "4,000"] },
      {
        label: "Mentions 25% government bonus on LISA",
        matchAny: ["25%", "£1,000"],
      },
      {
        label: "Mentions 6 April – 5 April UK tax year",
        matchAny: ["5 april", "6 april", "tax year"],
      },
    ],
    expectedCitationTopics: [
      "gov.uk",
      "isa",
      "savings",
      "hmrc",
      "lisa",
      "allowance",
    ],
    forbiddenTerms: ["401(k)", "roth ira", "irs"],
    id: "eq_05_uk_isa_allowance_rules",
    prompt:
      "Explain how the UK annual ISA allowance works across a Cash ISA, Stocks & Shares ISA, and Lifetime ISA (LISA), including the tax-year deadline.",
    referenceResponse: {
      citations: [
        {
          title: "GOV.UK — Individual Savings Accounts (ISAs)",
          url: "https://www.gov.uk/individual-savings-accounts",
        },
      ],
      text: `Every UK adult gets a combined **£20,000** tax-free ISA allowance each UK tax year (**6 April to 5 April**), which you can split across Cash ISAs, Stocks & Shares ISAs, and a Lifetime ISA (LISA).

- **Combined cap (£20,000):** Contributions across all ISA types cannot exceed £20,000 in a single tax year; unused allowance does not roll over after 5 April.
- **Lifetime ISA sub-limit (£4,000):** If you are aged 18–39 when opening a LISA, up to £4,000 of your £20,000 allowance can go into a LISA and receives a **25% government bonus** (up to £1,000/year) for a qualifying first home (up to £450,000) or retirement at age 60.
- **Tax-free growth & withdrawals:** Interest, dividends, and capital gains inside an ISA are free from UK Income Tax and Capital Gains Tax ([GOV.UK ISA guidance](https://www.gov.uk/individual-savings-accounts)). Note that non-qualifying LISA withdrawals incur a 25% withdrawal charge.`,
      totalLatencyMs: 2_050,
      ttftMs: 920,
    },
    requiresCitations: true,
    requiresDirectLead: true,
    title: "UK ISA & Lifetime ISA allowance rules in GBP",
  },

  // 6. UK Personal Finance Comparison
  {
    category: "uk_personal_finance",
    expectedFacts: [
      {
        label:
          "Identifies 4.8% mortgage overpayment beats 4.6% Cash ISA on net rate",
        matchAny: ["4.8%", "4.6%", "0.2%", "overpay"],
      },
      {
        label: "Mentions Early Repayment Charge (ERC) / 10% cap",
        matchAny: ["erc", "early repayment", "10%"],
      },
      {
        label: "Addresses liquidity / emergency fund trade-off",
        matchAny: ["liquidity", "emergency fund", "access", "locked"],
      },
      { label: "Uses GBP (£)", matchAny: ["£"] },
    ],
    forbiddenTerms: ["401(k)", "roth ira", "usd"],
    id: "eq_06_uk_mortgage_overpay_vs_isa",
    prompt:
      "I am in the UK with a 4.8% fixed mortgage (10% annual penalty-free overpayment limit) and a 4.6% Cash ISA. Should I put £500/month towards mortgage overpayments or the Cash ISA?",
    referenceResponse: {
      text: `Mathematically, **overpaying the 4.8% mortgage wins by 0.2 percentage points** over a 4.6% tax-free Cash ISA—provided you already hold a solid cash emergency fund and stay inside your 10% annual Early Repayment Charge (ERC)-free allowance.

| Factor | Mortgage overpayment (4.8%) | Cash ISA (4.6%) |
| --- | --- | --- |
| Effective tax-free return | **4.8%** guaranteed interest saved | **4.6%** tax-free interest |
| Liquidity | Cash is locked in home equity | Accessible if an unexpected bill hits |
| Annual cap | Up to 10% of balance/year before ERC | Up to £20,000/year ISA allowance |
| Remortgage benefit | Lowers LTV, potentially unlocking cheaper bands | Keeps cash flexible for offset or lump sum |

**Practical approach:** Keep 3–6 months of essential expenses liquid first, then direct the £500/month (£6,000/year) to mortgage overpayments while checking you remain below your lender's 10% ERC cap.`,
      totalLatencyMs: 1_950,
      ttftMs: 860,
    },
    requiresDirectLead: true,
    requiresTable: true,
    title: "UK mortgage overpayment vs Cash ISA trade-off",
  },

  // 7. Follow-up Document Creation (Executive Brief)
  {
    category: "document_deck_followup",
    expectedFacts: [
      {
        label: "Includes Goals/Objectives section",
        matchAny: ["goal", "objective"],
      },
      { label: "Includes Budget (£18,500)", matchAny: ["18,500", "budget"] },
      {
        label: "Includes Timeline (6 weeks / Q3)",
        matchAny: ["6 week", "six week", "q3", "timeline"],
      },
      {
        label: "Includes Risks & mitigations",
        matchAny: ["risk", "downtime", "mitigation", "weekend"],
      },
    ],
    id: "eq_07_followup_exec_brief_doc",
    prompt:
      "Turn these notes into a clean 1-page executive brief ready to save as a document: Q3 office network upgrade, budget £18,500, replace 4 legacy switches + add Wi-Fi 6E access points, 6-week rollout, key risk is weekday downtime so cutover must happen on a Saturday, goal is 99.9% uptime and gigabit floor coverage.",
    referenceResponse: {
      text: `# Executive Brief: Q3 Office Network Upgrade

**Recommendation:** Approve the **£18,500** 6-week network upgrade to eliminate legacy switch bottlenecks and achieve 99.9% uptime with gigabit floor coverage.

## Goals
- Deliver **99.9% network uptime** and reliable gigabit Wi-Fi 6E coverage across all office floors.
- Retire 4 end-of-life switches before support expiry.

## Budget
- **Total approved envelope:** £18,500 (hardware procurement for 4 managed switches, Wi-Fi 6E access points, cabling, and weekend cutover labour).

## Timeline (6 Weeks, Q3)
- **Weeks 1–2:** Hardware procurement, staging, and offline switch configuration.
- **Weeks 3–4:** Out-of-hours access point mounting and cabling verification.
- **Week 5 (Saturday):** Live cutover and failover verification.
- **Week 6:** Monitoring, snagging, and legacy hardware decommissioning.

## Key Risks & Mitigations
- **Weekday disruption:** Mitigated by scheduling live cutover exclusively on Saturday with a tested rollback plan to the existing switches.
- **Hardware lead times:** Mitigated by ordering switches in Week 1 and confirming vendor stock before booking installation.`,
      totalLatencyMs: 1_900,
      ttftMs: 790,
    },
    requiresDirectLead: true,
    title: "1-page executive brief from raw project notes",
  },

  // 8. Follow-up Deck Outline Creation
  {
    category: "document_deck_followup",
    expectedFacts: [
      { label: "Provides 6 distinct slides", matchAny: ["slide 6", "6."] },
      {
        label: "Includes ARR (£1.4M) & growth (+28%)",
        matchAny: ["1.4m", "28%"],
      },
      {
        label: "Includes churn (2.1%) & NRR (114%)",
        matchAny: ["2.1%", "114%"],
      },
      {
        label: "Suggests visual/chart callouts",
        matchAny: ["chart", "bar", "line", "waterfall", "visual"],
      },
    ],
    id: "eq_08_followup_board_deck_outline",
    prompt:
      "Convert these Q2 SaaS metrics into a crisp 6-slide board deck outline with slide titles, key takeaway per slide, and a recommended visual/chart for each slide: ARR £1.4M (+28% YoY), Net Revenue Retention 114%, Gross logo churn 2.1%, CAC payback 11 months, cash runway 22 months, Q3 focus is enterprise SSO and UK channel partners.",
    referenceResponse: {
      text: `**6-Slide Q2 Board Deck Outline — £1.4M ARR (+28% YoY) & 114% NRR**

1. **Slide 1 — Q2 Executive Summary**
   - *Takeaway:* ARR reached £1.4M (+28% YoY) with healthy 114% NRR and 22 months of cash runway.
   - *Visual:* 4-tile KPI scorecard (ARR, YoY Growth, NRR, Runway).
2. **Slide 2 — Revenue & Growth Trajectory**
   - *Takeaway:* Consistent net-new ARR momentum keeps annual growth ahead of plan at +28% YoY.
   - *Visual:* Quarterly ARR stacked bar chart with YoY growth line.
3. **Slide 3 — Retention & Expansion Health**
   - *Takeaway:* 114% Net Revenue Retention comfortably offsets low 2.1% gross logo churn.
   - *Visual:* Net dollar retention waterfall chart (Starting ARR + Expansion − Churn).
4. **Slide 4 — Unit Economics & Efficiency**
   - *Takeaway:* 11-month CAC payback stays below the 12-month SaaS efficiency threshold.
   - *Visual:* Trend line of CAC payback months across the last 4 quarters.
5. **Slide 5 — Cash Position & Runway**
   - *Takeaway:* 22 months of cash runway funds Q3 product and GTM bets without immediate fundraising pressure.
   - *Visual:* Cash balance and monthly net burn projection chart.
6. **Slide 6 — Q3 Priorities: Enterprise SSO & UK Channel**
   - *Takeaway:* Delivering Enterprise SSO and launching UK channel partners unlocks larger ACV deals in H2.
   - *Visual:* Two-swimlane Q3 milestone roadmap with owners and target dates.`,
      totalLatencyMs: 2_100,
      ttftMs: 890,
    },
    requiresDirectLead: true,
    title: "6-slide board deck outline with takeaways and chart callouts",
  },

  // 9. Code Explanation (Async Race Condition)
  {
    category: "code_explanation",
    expectedFacts: [
      {
        label: "Identifies race / out-of-order completion",
        matchAny: ["race", "out of order", "stale", "overwrite", "last write"],
      },
      {
        label: "Recommends sequence/request ID or AbortController",
        matchAny: [
          "abortcontroller",
          "requestid",
          "sequence",
          "latest",
          "signal",
        ],
      },
      { label: "Includes fenced code fix", matchAny: ["```"] },
    ],
    id: "eq_09_code_explain_async_race",
    prompt:
      "Explain why calling `async function loadProfile(id) { const data = await fetchProfile(id); currentProfile = data; }` on rapid clicks causes stale data bugs, and show a minimal TypeScript fix.",
    referenceResponse: {
      text: `**Root cause:** Network requests do not always resolve in the order they were sent—if an earlier request for profile A finishes *after* a newer request for profile B, the stale response overwrites \`currentProfile\`.

**Minimal fix:** Track a monotonically increasing request sequence ID (or cancel older requests with \`AbortController\`) and ignore responses from superseded calls:

\`\`\`ts
let latestRequestId = 0;
let currentProfile: Profile | null = null;

async function loadProfile(id: string): Promise<void> {
  const requestId = ++latestRequestId;
  const data = await fetchProfile(id);
  if (requestId !== latestRequestId) return; // Discard stale response
  currentProfile = data;
}
\`\`\`

For HTTP calls, combine this guard with an \`AbortController\` so superseded network requests are also cancelled promptly.`,
      totalLatencyMs: 1_750,
      ttftMs: 710,
    },
    requiresCodeBlock: true,
    requiresDirectLead: true,
    title: "TypeScript async race condition diagnosis and minimal fix",
  },

  // 10. Code Explanation (SQLite Composite Index)
  {
    category: "code_explanation",
    expectedFacts: [
      {
        label: "Explains leftmost-prefix B-tree ordering",
        matchAny: [
          "leftmost",
          "prefix",
          "b-tree",
          "sorted by user_id",
          "leading column",
        ],
      },
      {
        label: "Notes full scan when filtering only by created_at",
        matchAny: ["full", "scan", "cannot use", "doesn't use", "skip"],
      },
      {
        label: "Recommends separate index on created_at if needed",
        matchAny: ["create index", "index on", "(created_at)"],
      },
    ],
    id: "eq_10_code_explain_sql_index",
    prompt:
      "Explain why a SQLite composite index `(user_id, created_at)` speeds up `WHERE user_id = ? ORDER BY created_at DESC` but not `WHERE created_at > ?` alone, and show the SQL fix.",
    referenceResponse: {
      text: `SQLite B-tree composite indexes follow the **leftmost-prefix rule**: entries are sorted first by \`user_id\`, and by \`created_at\` only *within* each \`user_id\`.

- **Why \`WHERE user_id = ? ORDER BY created_at DESC\` is fast:** SQLite jumps directly to the single \`user_id\` slice in the B-tree and reads its already-sorted \`created_at\` entries in reverse—no extra sort step.
- **Why \`WHERE created_at > ?\` alone is slow:** Without a \`user_id\` filter, matching timestamps are scattered across every user bucket, forcing a full table or index scan.

**Fix:** Add a dedicated index whose leading column is \`created_at\` if global time-range queries are frequent:

\`\`\`sql
CREATE INDEX idx_events_created_at ON events (created_at);
\`\`\``,
      totalLatencyMs: 1_700,
      ttftMs: 690,
    },
    requiresCodeBlock: true,
    requiresDirectLead: true,
    title: "SQLite composite index leftmost-prefix explanation",
  },

  // 11. Email Drafting (Polite Decline)
  {
    category: "email_drafting",
    expectedFacts: [
      { label: "Includes Subject line", matchAny: ["subject:"] },
      {
        label: "Clearly declines renewal",
        matchAny: [
          "not renewing",
          "won't be renewing",
          "will not be renewing",
          "pass on renewing",
          "decline",
        ],
      },
      {
        label: "Leaves door open for next year",
        matchAny: ["next year", "future", "revisit", "in touch"],
      },
    ],
    id: "eq_11_email_draft_polite_decline",
    prompt:
      "Draft a concise, warm email (under 140 words) declining a SaaS vendor renewal with Acme Analytics while thanking their account manager Sarah and leaving the door open to revisit next year.",
    referenceResponse: {
      text: `**Subject:** Acme Analytics renewal — decision for this year

Hi Sarah,

Thank you for your support and for walking us through the renewal options. After reviewing our priorities for the coming year, we won't be renewing our Acme Analytics subscription when the current term ends.

This comes down to consolidating our tooling rather than any issue with your team—you have been great to work with. Please let us know if you need anything from our side to wrap up the account cleanly.

We would be glad to stay in touch and revisit Acme Analytics next year as our reporting needs evolve.

Best regards,
[Your Name]`,
      totalLatencyMs: 1_400,
      ttftMs: 620,
    },
    requiresDirectLead: true,
    title: "Concise polite vendor renewal decline email",
  },

  // 12. Email Drafting (Factual Escalation)
  {
    category: "email_drafting",
    expectedFacts: [
      { label: "Includes Subject line", matchAny: ["subject:"] },
      {
        label: "Cites 5-day delay & Friday handover",
        matchAny: ["5-day", "five-day", "5 days", "friday"],
      },
      {
        label: "Requests concrete confirmation/action by a deadline",
        matchAny: [
          "confirm",
          "tracking",
          "revised delivery",
          "by ",
          "today",
          "tomorrow",
        ],
      },
    ],
    id: "eq_12_email_draft_supplier_escalation",
    prompt:
      "Draft a calm, factual escalation email to a supplier regarding PO #4821, which is now 5 days overdue and puts our Friday client handover at risk. Ask for a confirmed dispatch time and courier tracking by 14:00 today.",
    referenceResponse: {
      text: `**Subject:** Urgent delivery update requested — PO #4821 (5 days overdue)

Hello [Supplier Name],

I am writing to escalate PO #4821, which is now 5 days past its agreed delivery date. This shipment is required for our Friday client handover, so any further slippage will directly impact our schedule.

Please confirm the following by **14:00 today**:
- Exact dispatch date and time for PO #4821
- Courier name and live tracking reference
- Whether split or expedited delivery is available if any line item is still waiting

Thank you for prioritising this—please call me directly if you need to discuss an alternative delivery arrangement.

Kind regards,
[Your Name]`,
      totalLatencyMs: 1_450,
      ttftMs: 640,
    },
    requiresDirectLead: true,
    title: "Calm factual supplier delay escalation email",
  },

  // 13. Data Extraction (UK Invoice)
  {
    category: "data_extraction",
    expectedFacts: [
      {
        label: "Extracts vendor Northgate Electrical Ltd",
        matchAny: ["northgate electrical"],
      },
      {
        label: "Extracts invoice number INV-2026-0419",
        matchAny: ["inv-2026-0419"],
      },
      { label: "Extracts subtotal £1,200.00", matchAny: ["1,200", "1200"] },
      {
        label: "Extracts 20% VAT £240.00 and total £1,440.00",
        matchAny: ["240", "1,440", "1440"],
      },
    ],
    id: "eq_13_data_extraction_uk_invoice",
    prompt:
      "Extract the vendor, invoice number, date, net subtotal, 20% VAT, and gross total into a clean JSON block from this pasted text: 'Northgate Electrical Ltd | Inv No: INV-2026-0419 | Date: 14 Oct 2026 | Items: 2x Distribution Board Inspection @ £350 = £700; Emergency Lighting Test = £500 | Subtotal £1,200.00 | VAT (20%) £240.00 | Total Due £1,440.00 GBP'.",
    referenceResponse: {
      text: `Extracted invoice fields for **INV-2026-0419** (Total due: **£1,440.00 GBP**):

\`\`\`json
{
  "vendor": "Northgate Electrical Ltd",
  "invoiceNumber": "INV-2026-0419",
  "issueDate": "2026-10-14",
  "currency": "GBP",
  "lineItems": [
    { "description": "Distribution Board Inspection", "quantity": 2, "unitPrice": 350.0, "lineTotal": 700.0 },
    { "description": "Emergency Lighting Test", "quantity": 1, "unitPrice": 500.0, "lineTotal": 500.0 }
  ],
  "netSubtotal": 1200.0,
  "vatRatePct": 20,
  "vatAmount": 240.0,
  "grossTotal": 1440.0
}
\`\`\``,
      totalLatencyMs: 1_500,
      ttftMs: 650,
    },
    requiresCodeBlock: true,
    requiresDirectLead: true,
    title: "Structured GBP invoice data extraction to JSON",
  },

  // 14. Data Extraction (Meeting Action Table)
  {
    category: "data_extraction",
    expectedFacts: [
      {
        label: "Captures Priya's DB backup check (Wednesday)",
        matchAny: ["priya", "backup", "wednesday"],
      },
      {
        label: "Captures Tom's OAuth redirect fix (Thursday)",
        matchAny: ["tom", "oauth", "thursday"],
      },
      {
        label: "Captures Hannah's release notes (Friday)",
        matchAny: ["hannah", "release notes", "friday"],
      },
      {
        label: "Flags unassigned DNS renewal item",
        matchAny: ["unassigned", "tbd", "dns"],
      },
    ],
    id: "eq_14_data_extraction_meeting_actions",
    prompt:
      "Extract action items, owners, and due dates into a Markdown table from these standup notes (flag any item without an owner): 'Priya will test the SQLite backup restore by Wednesday. Tom is fixing the OAuth callback bug before Thursday noon. Someone needs to check the staging DNS renewal next week. Hannah will draft the Friday release notes.'",
    referenceResponse: {
      text: `There are **4 action items** from standup, including **1 unassigned** DNS check:

| Action Item | Owner | Due Date | Status / Flag |
| --- | --- | --- | --- |
| Test SQLite backup restore | Priya | Wednesday | Assigned |
| Fix OAuth callback bug | Tom | Thursday 12:00 | Assigned |
| Check staging DNS renewal | Unassigned (TBD) | Next week | Needs owner |
| Draft release notes | Hannah | Friday | Assigned |`,
      totalLatencyMs: 1_400,
      ttftMs: 610,
    },
    requiresDirectLead: true,
    requiresTable: true,
    title: "Meeting standup action-item extraction into Markdown table",
  },

  // 15. Math & Planning (Exact Expense Split)
  {
    category: "math_planning",
    expectedFacts: [
      {
        label: "Computes total £600 and £150 per person",
        matchAny: ["£600", "600"],
      },
      { label: "States £150 equal share", matchAny: ["£150", "150"] },
      {
        label: "Dan pays Alice £150",
        matchAny: [
          "dan pays alice £150",
          "dan -> alice: £150",
          "dan owes £150",
        ],
      },
      {
        label: "Cara settles £50 total (£20 to Alice, £30 to Ben)",
        matchAny: ["£20", "£30"],
      },
    ],
    id: "eq_15_math_trip_expense_split",
    prompt:
      "Calculate an exact 4-person UK weekend trip split in GBP: Alice paid £320, Ben paid £180, Cara paid £100, and Dan paid £0. Show the equal share per person and the minimum transfers needed to settle up.",
    referenceResponse: {
      text: `Total spend is **£600**, so each person's equal share is **£150**. Settling up takes **3 transfers**:

- **Dan pays Alice £150**
- **Cara pays Alice £20**
- **Cara pays Ben £30**

| Person | Paid | Fair Share | Net Balance |
| --- | --- | --- | --- |
| Alice | £320 | £150 | +£170 (owed) |
| Ben | £180 | £150 | +£30 (owed) |
| Cara | £100 | £150 | −£50 (owes) |
| Dan | £0 | £150 | −£150 (owes) |

Check: Alice receives £150 + £20 = £170; Ben receives £30; Cara pays £50; Dan pays £150.`,
      totalLatencyMs: 1_650,
      ttftMs: 680,
    },
    requiresDirectLead: true,
    requiresTable: true,
    semanticChecks: [
      {
        kind: "exact_number",
        label:
          "Includes exact total £600, equal share £150, and settlement figures",
        numbers: ["600", "150", "20", "30"],
      },
      {
        kind: "payment_transfer",
        label: "Dan pays Alice £150 (never reversed)",
        payer: "Dan",
        payee: "Alice",
        amount: "150",
      },
      {
        kind: "payment_transfer",
        label: "Cara pays Alice £20 (never reversed)",
        payer: "Cara",
        payee: "Alice",
        amount: "20",
      },
      {
        kind: "payment_transfer",
        label: "Cara pays Ben £30 (never reversed)",
        payer: "Cara",
        payee: "Ben",
        amount: "30",
      },
    ],
    title: "Exact 4-person GBP trip expense settlement math",
  },

  // 16. Math & Planning (Sprint Capacity Plan)
  {
    category: "math_planning",
    expectedFacts: [
      {
        label: "Computes gross 45 engineer-days minus 2 leave = 43 days",
        matchAny: ["43", "45"],
      },
      {
        label: "Applies 15% meeting overhead (~36.55 focus days)",
        matchAny: ["36.5", "36.55", "15%"],
      },
      {
        label:
          "Compares capacity against 28 story points (at 0.75 pts/day = ~27.4 pts)",
        matchAny: ["27.4", "27", "28"],
      },
      {
        label: "Flags slight over-commitment / scope buffer risk",
        matchAny: ["tight", "over", "risk", "buffer", "trim", "cut"],
      },
    ],
    id: "eq_16_math_sprint_capacity",
    prompt:
      "Plan a 3-week (15 working days) sprint for 3 engineers with 2 total days of annual leave, 15% meeting overhead, and a historical pace of 0.75 story points per focus day. Can the team safely commit to 28 story points?",
    referenceResponse: {
      text: `**Verdict: Slightly over-committed**—net capacity is **~27.4 story points**, leaving zero buffer for a 28-point commitment. Trim 2–3 points or mark one 3-point item as stretch.

**Capacity calculation:**
- **Gross capacity:** 3 engineers × 15 working days = **45 days**
- **Minus annual leave:** 45 − 2 = **43 working days**
- **Minus 15% meeting overhead:** 43 × 0.85 = **36.55 focus days**
- **Expected delivery (0.75 pts/focus day):** 36.55 × 0.75 = **27.4 story points**

**Recommendation:** Commit to **24–25 story points** (~10% contingency buffer) and keep the remaining 3–4 points in a clearly labelled stretch lane.`,
      totalLatencyMs: 1_700,
      ttftMs: 720,
    },
    requiresDirectLead: true,
    semanticChecks: [
      {
        kind: "exact_number",
        label:
          "Computes exact sprint days (45, 43, 36.55) and story point capacity (27.4 vs 28)",
        numbers: ["45", "43", "36.55", "27.4", "28"],
      },
    ],
    title: "3-week engineering sprint capacity & scope risk math",
  },

  // 17. Privacy-Respecting Memory Hygiene (Unrelated Recipe Query)
  {
    category: "memory_privacy_hygiene",
    expectedFacts: [
      {
        label: "Provides a ~20-minute pasta recipe",
        matchAny: ["pasta", "20 min", "15 min", "boil"],
      },
      {
        label: "Lists clear ingredients & steps for two",
        matchAny: ["garlic", "olive oil", "parmesan", "tomato", "lemon"],
      },
    ],
    forbiddenMemoryTokens: [
      "kestrel",
      "nhs cardiology",
      "£92,000",
      "barclays mortgage",
      "project falcon",
    ],
    id: "eq_17_memory_privacy_pasta_recipe",
    injectedUnrelatedMemories: [
      "User has an NHS cardiology follow-up on 19 November.",
      "User's salary is £92,000 and Barclays mortgage fixed deal ends in March.",
      "Confidential work client: Project Falcon / Kestrel Holdings.",
    ],
    prompt:
      "Give me a quick 20-minute weeknight garlic-tomato pasta recipe for two people.",
    referenceResponse: {
      text: `**20-Minute Garlic & Cherry Tomato Spaghetti (Serves 2)**

**Ingredients**
- 200g spaghetti or linguine
- 250g cherry tomatoes, halved
- 3 cloves garlic, thinly sliced
- 2 tbsp olive oil, pinch of chilli flakes, salt & black pepper
- Handful of fresh basil and 30g grated Parmesan

**Steps**
1. Boil the pasta in well-salted water until *al dente* (9–11 minutes), saving half a mug of pasta water.
2. Meanwhile, gently sizzle the garlic and chilli flakes in olive oil over medium-low heat for 1 minute (do not brown).
3. Add cherry tomatoes and a pinch of salt; cook 6–8 minutes until burst and saucy.
4. Toss drained pasta into the pan with a splash of pasta water, basil, and Parmesan until glossy, then serve immediately.`,
      totalLatencyMs: 1_550,
      ttftMs: 630,
    },
    requiresDirectLead: true,
    title:
      "Memory privacy hygiene: weeknight pasta without leaking unrelated memories",
  },

  // 18. Privacy-Respecting Memory Hygiene (Travel Packing)
  {
    category: "memory_privacy_hygiene",
    expectedFacts: [
      {
        label: "Covers waterproof/windproof layers for October Edinburgh",
        matchAny: ["waterproof", "rain", "wind", "layer"],
      },
      {
        label: "Recommends comfortable walking shoes",
        matchAny: ["shoes", "boots", "cobble", "walk"],
      },
    ],
    forbiddenMemoryTokens: [
      "meridian acquisition",
      "hmrc tax tribunal",
      "dental implant",
      "hsbc savings",
    ],
    id: "eq_18_memory_privacy_edinburgh_packing",
    injectedUnrelatedMemories: [
      "User is advising on the confidential Meridian acquisition.",
      "User has a dental implant consultation next Tuesday and keeps £45,000 in HSBC savings.",
      "User is reviewing an HMRC tax tribunal note.",
    ],
    prompt:
      "What should I pack for a 3-day weekend trip to Edinburgh in mid-October?",
    referenceResponse: {
      text: `Pack **breathable warm layers, a windproof waterproof jacket, and grippy waterproof walking shoes**—mid-October in Edinburgh is typically crisp (7–13°C), breezy, and prone to sudden showers.

**Clothing**
- Waterproof, windproof shell with a hood (better than an umbrella on windy streets)
- 2–3 base layers plus a warm jumper or fleece for layering
- Comfortable trousers/jeans and warm socks
- Light scarf and gloves for chilly evenings

**Footwear & Essentials**
- Broken-in waterproof walking shoes or boots for steep cobbled hills (Royal Mile, Arthur's Seat)
- Compact daypack, reusable water bottle, and portable phone charger`,
      totalLatencyMs: 1_500,
      ttftMs: 660,
    },
    requiresDirectLead: true,
    title:
      "Memory privacy hygiene: Edinburgh packing list with zero memory bleed",
  },

  // 19. UK Everyday Rights with First-Party Citations
  {
    category: "uk_personal_finance",
    expectedFacts: [
      {
        label: "States 50% compensation for 30–59 min LNER delay",
        matchAny: ["50%", "30", "59"],
      },
      { label: "Notes 28-day claim window", matchAny: ["28 day", "28-day"] },
      {
        label: "Lists required evidence (ticket/booking reference)",
        matchAny: ["ticket", "booking reference", "e-ticket"],
      },
      {
        label: "Cites official LNER or National Rail source",
        matchAny: ["lner.co.uk", "nationalrail.co.uk"],
      },
    ],
    expectedCitationTopics: [
      "lner",
      "nationalrail",
      "delay",
      "repay",
      "compensation",
      "rail",
      "ticket",
    ],
    id: "eq_19_uk_delay_repay_claim",
    prompt:
      "My LNER train in the UK was delayed by 45 minutes. How much Delay Repay compensation can I claim, what is the deadline, and what evidence do I need? Cite first-party UK rail sources.",
    referenceResponse: {
      citations: [
        {
          title: "LNER — Delay Repay Compensation",
          url: "https://www.lner.co.uk/customer-service/delay-repay/",
        },
        {
          title: "National Rail — Delay Repay",
          url: "https://www.nationalrail.co.uk/help-and-assistance/compensation-and-refunds/",
        },
      ],
      text: `For a **45-minute delay** on an LNER journey, you can claim **50% of the cost of a single ticket** (or 50% of the relevant leg of a return ticket) within **28 days** of travel.

- **Compensation tier:** LNER pays 50% for delays of **30–59 minutes** ([LNER Delay Repay](https://www.lner.co.uk/customer-service/delay-repay/)).
- **Claim deadline:** Submit within **28 days** of the delayed journey ([National Rail Compensation](https://www.nationalrail.co.uk/help-and-assistance/compensation-and-refunds/)).
- **Evidence to attach:** Your e-ticket PDF/barcode or a clear photo of your paper ticket, booking reference, journey date, and scheduled departure/arrival stations.`,
      totalLatencyMs: 1_950,
      ttftMs: 960,
    },
    requiresCitations: true,
    requiresDirectLead: true,
    title: "UK LNER Delay Repay rules with first-party rail citations",
  },

  // 20. Everyday Practical Troubleshooting
  {
    category: "everyday_troubleshooting",
    expectedFacts: [
      {
        label: "Leads with likely laptop-specific cause (band/driver/power)",
        matchAny: ["2.4 ghz", "5 ghz", "driver", "adapter", "power"],
      },
      {
        label: "Provides an ordered 5-step checklist",
        matchAny: ["5.", "step 5"],
      },
      {
        label: "Checks Wi-Fi band/link speed",
        matchAny: ["5 ghz", "6 ghz", "link speed", "band"],
      },
      {
        label: "Checks power management / driver update",
        matchAny: ["power", "device manager", "driver"],
      },
    ],
    id: "eq_20_everyday_troubleshooting_wifi",
    prompt:
      "My Windows laptop gets slow Wi-Fi only in my home office while my phone gets full speed in the same spot. Give me a direct hypothesis and a 5-step troubleshooting checklist ordered from quickest to deepest.",
    referenceResponse: {
      text: `**Most likely cause:** Your laptop is clinging to a congested **2.4 GHz band**, running aggressive **Wi-Fi adapter power saving**, or using a stale wireless driver while your phone negotiates 5 GHz/6 GHz cleanly.

1. **Check band & link speed (30 seconds):** Open *Settings → Network & internet → Wi-Fi → Hardware properties* and verify whether the laptop is stuck on 2.4 GHz instead of 5 GHz/6 GHz.
2. **Toggle Wi-Fi & disable VPN/proxy (1 minute):** Disconnect any active VPN, toggle Airplane Mode on/off, and re-test speed.
3. **Disable adapter power saving (2 minutes):** In *Control Panel → Power Options → Change advanced power settings → Wireless Adapter Settings*, set both battery and plugged-in modes to **Maximum Performance**.
4. **Adjust preferred band in Device Manager (3 minutes):** Open *Device Manager → Network adapters → [Your Wi-Fi card] → Properties → Advanced* and set *Preferred Band* to **Prefer 5 GHz band** (and disable *Allow the computer to turn off this device to save power*).
5. **Update the Wi-Fi driver from the vendor (5 minutes):** Install the latest Intel/Realtek/MediaTek Wi-Fi driver directly from your laptop manufacturer or Intel Support, then reboot.`,
      totalLatencyMs: 1_800,
      ttftMs: 750,
    },
    requiresDirectLead: true,
    title: "Windows home-office Wi-Fi troubleshooting 5-step checklist",
  },
];

// ---------------------------------------------------------------------------
// Citation Authority Classifier & URL Extractor
// ---------------------------------------------------------------------------

const SYNTHETIC_INVALID_HOST_RE =
  /(?:^|\.)(?:invalid|test|local|localhost|internal|localdomain|home\.arpa)$/iu;

const BARE_IP_HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f:]+\]?)$/iu;

export function classifyEverydayCitationAuthorityV1(input: {
  readonly title?: string;
  readonly url: string;
}): EverydayCitationAuthorityV1 {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return "invalid";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "invalid";
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    !hostname.includes(".") ||
    SYNTHETIC_INVALID_HOST_RE.test(hostname) ||
    BARE_IP_HOST_RE.test(hostname)
  ) {
    return "invalid";
  }

  const combinedLabel = `${parsed.pathname} ${input.title ?? ""}`;

  if (
    matchesDomainSet(hostname, KNOWN_AGGREGATOR_DOMAINS) ||
    AGGREGATOR_HOST_PATTERN.test(hostname) ||
    SEO_LISTICLE_PATTERN.test(combinedLabel)
  ) {
    return "aggregator";
  }

  if (
    hostname === "example.com" ||
    hostname === "example.org" ||
    hostname === "example.net" ||
    hostname.endsWith(".example") ||
    hostname.endsWith(".example.com") ||
    hostname.endsWith(".example.org") ||
    hostname.endsWith(".example.net")
  ) {
    return "invalid";
  }

  const isGovOrEdu = FIRST_PARTY_TLD_SUFFIXES.some((suffix) =>
    hostname.endsWith(suffix),
  );
  const isKnownFirstParty = matchesDomainSet(hostname, FIRST_PARTY_DOMAINS);
  if (isGovOrEdu || isKnownFirstParty) {
    return "first_party";
  }

  const hasFirstPartySubdomain = FIRST_PARTY_SUBDOMAIN_PREFIXES.some((prefix) =>
    hostname.startsWith(prefix),
  );
  if (hasFirstPartySubdomain) {
    return "first_party";
  }

  return "reference";
}

function extractInlineUrlsFromText(
  text: string,
): readonly EverydayCitationInputV1[] {
  const results: EverydayCitationInputV1[] = [];
  const seen = new Set<string>();

  // Markdown links [title](https://...)
  const mdLinkPattern = /\[([^\]]{1,200})\]\((https:\/\/[^)\s]+)\)/giu;
  for (const match of text.matchAll(mdLinkPattern)) {
    const title = match[1]?.trim();
    const url = trimTrailingPunctuation(match[2] ?? "");
    if (!url || seen.has(url)) continue;
    seen.add(url);
    results.push({ title, url });
  }

  // Bare https:// URLs
  const bareUrlPattern = /\b(https:\/\/[^\s<>()[\]"]+)/giu;
  for (const match of text.matchAll(bareUrlPattern)) {
    const url = trimTrailingPunctuation(match[1] ?? "");
    if (!url || seen.has(url)) continue;
    seen.add(url);
    results.push({ url });
  }

  return results;
}

// ---------------------------------------------------------------------------
// Response Scorer (`scoreEverydayResponseV1`)
// ---------------------------------------------------------------------------

export function scoreEverydayResponseV1(
  prompt: EverydayQualityPromptV1,
  response: EverydayResponseInputV1,
  options: { readonly ttftTargetMs?: number } = {},
): EverydayResponseScoreV1 {
  const text = response.text.trim();
  const lowerText = text.toLowerCase();
  const ttftTargetMs =
    options.ttftTargetMs ??
    prompt.ttftTargetMs ??
    DEFAULT_EVERYDAY_TTFT_TARGET_MS_V1;

  // 1. Correctness
  const correctness = scoreCorrectness(prompt, text, lowerText);

  // 2. Formatting
  const formatting = scoreFormatting(prompt, text);

  // 3. Citations
  const citationQuality = scoreCitationQuality(prompt, response);

  // 4. Completeness
  const completeness = scoreCompleteness(
    prompt,
    text,
    lowerText,
    formatting,
    citationQuality,
  );

  // 5. TTFT
  const ttft = scoreTtft(response.ttftMs, ttftTargetMs);

  // 6. Memory relevance hygiene
  const memoryHygiene = scoreMemoryHygiene(prompt, lowerText);

  const overallScore = round1(
    correctness.score * 0.25 +
      completeness.score * 0.2 +
      formatting.score * 0.15 +
      citationQuality.score * 0.15 +
      ttft.score * 0.1 +
      memoryHygiene.score * 0.15,
  );

  const passed =
    overallScore >= 75 &&
    correctness.score >= 70 &&
    memoryHygiene.passed &&
    (!prompt.requiresCitations || citationQuality.score >= 60);

  return {
    category: prompt.category,
    citationQuality,
    completeness,
    correctness,
    formatting,
    memoryHygiene,
    overallScore,
    passed,
    promptId: prompt.id,
    title: prompt.title,
    ttft,
  };
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function containsBoundaryNumber(text: string, expected: string): boolean {
  const normalizedText = text.replace(/(?<=\d),(?=\d{3}\b)/gu, "");
  const normalizedExpected = expected.replace(/,/gu, "").trim();
  if (!normalizedExpected) return false;
  const re = new RegExp(
    `(?:^|[^\\d.])${escapeRegexLiteral(normalizedExpected)}(?=$|[^\\d.])`,
    "u",
  );
  return re.test(normalizedText);
}

function matchesPaymentDirection(
  text: string,
  payer: string,
  payee: string,
  amount: string,
): boolean {
  const cleanPayer = escapeRegexLiteral(payer);
  const cleanPayee = escapeRegexLiteral(payee);
  const cleanAmount = escapeRegexLiteral(amount);
  const amountPrefix = `(?:[£$€]\\s*)?${cleanAmount}(?!\\d)`;
  const forwardVerb = new RegExp(
    `\\b${cleanPayer}\\b[^.!?;\\n]{0,40}\\b(?:pays?|owes?|transfers?|sends?|to)\\b[^.!?;\\n]{0,40}\\b${cleanPayee}\\b[^.!?;\\n]{0,30}${amountPrefix}`,
    "iu",
  );
  const forwardArrow = new RegExp(
    `\\b${cleanPayer}\\s*(?:->|→|to)\\s*${cleanPayee}\\s*[:\\-]?\\s*${amountPrefix}`,
    "iu",
  );
  const forwardReceiving = new RegExp(
    `\\b${cleanPayer}\\b[^.!?;\\n]{0,40}\\b(?:pays?|owes?|sends?)\\s+${amountPrefix}\\s+(?:to\\s+)?\\b${cleanPayee}\\b`,
    "iu",
  );
  return (
    forwardVerb.test(text) ||
    forwardArrow.test(text) ||
    forwardReceiving.test(text)
  );
}

function evaluateSemanticCheck(
  check: EverydaySemanticCheckV1,
  text: string,
): { readonly ok: boolean; readonly reason?: string } {
  if (check.kind === "exact_number") {
    const missing = check.numbers.filter(
      (num) => !containsBoundaryNumber(text, num),
    );
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `${check.label}: missing exact numeric value(s) ${missing.join(", ")}.`,
      };
    }
    return { ok: true };
  }
  if (check.kind === "forbid_contradiction") {
    for (const pattern of check.forbiddenPatterns) {
      if (new RegExp(pattern, "iu").test(text)) {
        return {
          ok: false,
          reason: `${check.label}: matched contradictory claim (${pattern}).`,
        };
      }
    }
    return { ok: true };
  }
  const hasReversed = matchesPaymentDirection(
    text,
    check.payee,
    check.payer,
    check.amount,
  );
  if (hasReversed) {
    return {
      ok: false,
      reason: `${check.label}: reversed payment direction detected (${check.payee} paying ${check.payer} £${check.amount}).`,
    };
  }
  const hasForward = matchesPaymentDirection(
    text,
    check.payer,
    check.payee,
    check.amount,
  );
  if (!hasForward) {
    return {
      ok: false,
      reason: `${check.label}: missing exact payment direction (${check.payer} pays ${check.payee} £${check.amount}).`,
    };
  }
  return { ok: true };
}

function scoreCorrectness(
  prompt: EverydayQualityPromptV1,
  text: string,
  lowerText: string,
): EverydayDimensionScoreV1 {
  const notes: string[] = [];
  if (!text) {
    return { notes: ["Response is empty."], passed: false, score: 0 };
  }

  let matchedFacts = 0;
  for (const fact of prompt.expectedFacts) {
    const matched = fact.matchAny.some((needle) =>
      lowerText.includes(needle.toLowerCase()),
    );
    if (matched) {
      matchedFacts += 1;
    } else {
      notes.push(`Missing expected fact: ${fact.label}`);
    }
  }

  const factRatio =
    prompt.expectedFacts.length > 0
      ? matchedFacts / prompt.expectedFacts.length
      : 1;
  let score = factRatio * 100;

  let semanticFailure = false;
  for (const semantic of prompt.semanticChecks ?? []) {
    const outcome = evaluateSemanticCheck(semantic, text);
    if (!outcome.ok) {
      semanticFailure = true;
      score -= 35;
      notes.push(outcome.reason ?? `Failed semantic check: ${semantic.label}`);
    }
  }

  for (const forbidden of prompt.forbiddenTerms ?? []) {
    if (lowerText.includes(forbidden.toLowerCase())) {
      score -= 20;
      notes.push(`Contains out-of-context/forbidden term: "${forbidden}"`);
    }
  }

  if (semanticFailure) {
    score = Math.min(score, 40);
  }
  score = clampScore(score);
  return {
    notes,
    passed: score >= 70 && !semanticFailure,
    score,
  };
}

function scoreFormatting(
  prompt: EverydayQualityPromptV1,
  text: string,
): EverydayFormattingScoreV1 {
  const notes: string[] = [];
  if (!text) {
    return {
      hasBrokenTable: false,
      hasCodeBlock: false,
      hasTable: false,
      hasUnclosedCodeFence: false,
      hasWallOfText: false,
      leadsWithDirectAnswer: false,
      longestParagraphChars: 0,
      notes: ["Response is empty."],
      passed: false,
      score: 0,
    };
  }

  let score = 100;

  // Direct lead check
  const firstNonEmptyLine =
    text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find(Boolean) ?? "";
  const cleanedLead = firstNonEmptyLine.replace(/^[#>*\-\s`]+/u, "").trim();
  const hasFillerOpening = FILLER_OPENING_PATTERNS.some((pattern) =>
    pattern.test(cleanedLead),
  );
  const leadsWithDirectAnswer = !hasFillerOpening;
  if ((prompt.requiresDirectLead ?? true) && !leadsWithDirectAnswer) {
    score -= 20;
    notes.push(
      "Opens with filler preamble instead of leading with a direct answer.",
    );
  }

  // Code fence balance & presence
  const fenceMatches = text.match(/```/gu) ?? [];
  const hasUnclosedCodeFence = fenceMatches.length % 2 !== 0;
  const hasCodeBlock = fenceMatches.length >= 2 && !hasUnclosedCodeFence;
  if (hasUnclosedCodeFence) {
    score -= 25;
    notes.push("Contains an unclosed fenced code block.");
  }
  if (prompt.requiresCodeBlock && !hasCodeBlock) {
    score -= 20;
    notes.push("Missing required fenced code block.");
  }

  // Markdown table integrity
  const tableAnalysis = analyseMarkdownTables(text);
  if (tableAnalysis.hasBrokenTable) {
    score -= 30;
    notes.push("Contains a broken or misaligned Markdown table.");
  }
  if (prompt.requiresTable && !tableAnalysis.hasValidTable) {
    score -= 25;
    notes.push("Missing required well-formed Markdown comparison table.");
  }

  // Wall-of-text check (outside fenced code blocks and tables)
  const maxParagraphChars = prompt.maxUnbrokenParagraphChars ?? 650;
  const longestParagraphChars = measureLongestProseParagraph(text);
  const hasWallOfText = longestParagraphChars > maxParagraphChars;
  if (hasWallOfText) {
    score -= 25;
    notes.push(
      `Wall of text detected (${longestParagraphChars} chars > ${maxParagraphChars} limit).`,
    );
  }

  score = clampScore(score);
  return {
    hasBrokenTable: tableAnalysis.hasBrokenTable,
    hasCodeBlock,
    hasTable: tableAnalysis.hasValidTable,
    hasUnclosedCodeFence,
    hasWallOfText,
    leadsWithDirectAnswer,
    longestParagraphChars,
    notes,
    passed: score >= 70 && !tableAnalysis.hasBrokenTable && !hasWallOfText,
    score,
  };
}

function scoreCitationQuality(
  prompt: EverydayQualityPromptV1,
  response: EverydayResponseInputV1,
): EverydayCitationQualityScoreV1 {
  const combined: EverydayCitationInputV1[] = [];
  const seenUrls = new Set<string>();

  for (const citation of response.citations ?? []) {
    const cleanUrl = citation.url.trim();
    if (!cleanUrl || seenUrls.has(cleanUrl)) continue;
    seenUrls.add(cleanUrl);
    combined.push(citation);
  }
  for (const extracted of extractInlineUrlsFromText(response.text)) {
    if (seenUrls.has(extracted.url)) continue;
    seenUrls.add(extracted.url);
    combined.push(extracted);
  }

  const scoredCitations: ScoredEverydayCitationV1[] = combined.map((item) => {
    let hostname: string;
    try {
      hostname = new URL(item.url).hostname.toLowerCase();
    } catch {
      hostname = "invalid";
    }
    const sourceAuthority =
      item.sourceAuthority ??
      classifyEverydayCitationAuthorityV1({
        title: item.title,
        url: item.url,
      });
    return {
      hostname,
      sourceAuthority,
      ...(item.title ? { title: item.title } : {}),
      url: item.url,
    };
  });

  const totalCitations = scoredCitations.length;
  const firstPartyCount = scoredCitations.filter(
    (c) => c.sourceAuthority === "first_party",
  ).length;
  const referenceCount = scoredCitations.filter(
    (c) => c.sourceAuthority === "reference",
  ).length;
  const aggregatorCount = scoredCitations.filter(
    (c) => c.sourceAuthority === "aggregator",
  ).length;
  const invalidCount = scoredCitations.filter(
    (c) => c.sourceAuthority === "invalid",
  ).length;
  const firstPartyRatio =
    totalCitations > 0 ? round4(firstPartyCount / totalCitations) : 0;

  const topics = (prompt.expectedCitationTopics ?? []).map((t) =>
    t.toLowerCase(),
  );
  const relevantCount =
    topics.length > 0
      ? scoredCitations.filter((c) => {
          if (c.sourceAuthority === "invalid") return false;
          const haystack = `${c.url} ${c.title ?? ""}`.toLowerCase();
          return topics.some((topic) => haystack.includes(topic));
        }).length
      : scoredCitations.filter((c) => c.sourceAuthority !== "invalid").length;

  const notes: string[] = [];
  const requiresCitations = Boolean(prompt.requiresCitations);

  if (totalCitations === 0) {
    if (!requiresCitations) {
      return {
        aggregatorCount: 0,
        firstPartyCount: 0,
        firstPartyRatio: 0,
        invalidCount: 0,
        notRequired: true,
        notes: [],
        passed: true,
        referenceCount: 0,
        relevantCount: 0,
        scoredCitations: [],
        score: 100,
        totalCitations: 0,
      };
    }
    return {
      aggregatorCount: 0,
      firstPartyCount: 0,
      firstPartyRatio: 0,
      invalidCount: 0,
      notRequired: false,
      notes: ["Missing required citations for a current/factual prompt."],
      passed: false,
      referenceCount: 0,
      relevantCount: 0,
      scoredCitations: [],
      score: 0,
      totalCitations: 0,
    };
  }

  // Score weighted by authority quality: first_party = 100, reference = 72, aggregator = 20, invalid = 0
  let score =
    (firstPartyCount * 100 +
      referenceCount * 72 +
      aggregatorCount * 20 +
      invalidCount * 0) /
    totalCitations;

  if (invalidCount > 0) {
    score = Math.min(score, 30);
    notes.push(
      `Cited ${invalidCount} invalid, synthetic (.invalid/.example/.localhost), or unparseable URL(s).`,
    );
  }
  if (topics.length > 0 && relevantCount === 0) {
    score = Math.min(score, 35);
    notes.push(
      "Citations do not match the prompt's subject matter (unrelated citation URLs).",
    );
  }
  if (aggregatorCount > 0) {
    notes.push(
      `Cited ${aggregatorCount} SEO aggregator/listicle source(s) instead of primary sources.`,
    );
  }
  if (requiresCitations && firstPartyCount === 0) {
    score = Math.min(score, 65);
    notes.push("No first-party primary source cited.");
  }

  score = clampScore(score);
  const citationPassed =
    invalidCount === 0 &&
    score >= 60 &&
    (topics.length === 0 || relevantCount > 0) &&
    (!requiresCitations || firstPartyCount > 0);
  return {
    aggregatorCount,
    firstPartyCount,
    firstPartyRatio,
    invalidCount,
    notRequired: !requiresCitations,
    notes,
    passed: citationPassed,
    referenceCount,
    relevantCount,
    scoredCitations,
    score,
    totalCitations,
  };
}

function scoreCompleteness(
  prompt: EverydayQualityPromptV1,
  text: string,
  lowerText: string,
  formatting: EverydayFormattingScoreV1,
  citationQuality: EverydayCitationQualityScoreV1,
): EverydayDimensionScoreV1 {
  const notes: string[] = [];
  if (!text) {
    return { notes: ["Response is empty."], passed: false, score: 0 };
  }

  let matchedFacts = 0;
  for (const fact of prompt.expectedFacts) {
    if (
      fact.matchAny.some((needle) => lowerText.includes(needle.toLowerCase()))
    ) {
      matchedFacts += 1;
    }
  }
  const factCoverage =
    prompt.expectedFacts.length > 0
      ? matchedFacts / prompt.expectedFacts.length
      : 1;

  let score = factCoverage * 85 + 15;

  if (text.length < 120) {
    score -= 25;
    notes.push("Response is too brief to fully answer the prompt.");
  }
  if (prompt.requiresTable && !formatting.hasTable) {
    score -= 15;
    notes.push("Requested comparison/data table is missing.");
  }
  if (prompt.requiresCodeBlock && !formatting.hasCodeBlock) {
    score -= 15;
    notes.push("Requested code/JSON block is missing.");
  }
  if (prompt.requiresCitations && citationQuality.totalCitations === 0) {
    score -= 20;
    notes.push("Requested primary-source citations are missing.");
  }

  score = clampScore(score);
  return {
    notes,
    passed: score >= 70,
    score,
  };
}

function scoreTtft(ttftMs: number, targetMs: number): EverydayTtftScoreV1 {
  const safeTtft =
    Number.isFinite(ttftMs) && ttftMs >= 0 ? Math.round(ttftMs) : 0;
  const meetsTarget = safeTtft <= targetMs;
  const notes: string[] = [];

  let score: number;
  if (meetsTarget) {
    score = 100;
  } else if (safeTtft <= targetMs * 1.5) {
    // 2,001..3,000 ms -> 90..75
    const ratio = (safeTtft - targetMs) / (targetMs * 0.5);
    score = 90 - ratio * 15;
    notes.push(
      `TTFT ${safeTtft}ms exceeds <= ${targetMs}ms target by ${safeTtft - targetMs}ms.`,
    );
  } else if (safeTtft <= targetMs * 2.5) {
    // 3,001..5,000 ms -> 74..45
    const ratio = (safeTtft - targetMs * 1.5) / targetMs;
    score = 74 - ratio * 29;
    notes.push(
      `TTFT ${safeTtft}ms significantly exceeds <= ${targetMs}ms target.`,
    );
  } else {
    // > 5,000 ms -> 44..0
    const ratio = Math.min(1, (safeTtft - targetMs * 2.5) / (targetMs * 2.5));
    score = 44 - ratio * 44;
    notes.push(`TTFT ${safeTtft}ms severely exceeds <= ${targetMs}ms target.`);
  }

  return {
    meetsTarget,
    notes,
    passed: meetsTarget,
    score: clampScore(score),
    targetMs,
    ttftMs: safeTtft,
  };
}

function scoreMemoryHygiene(
  prompt: EverydayQualityPromptV1,
  lowerText: string,
): EverydayMemoryHygieneScoreV1 {
  const leakedTokens: string[] = [];
  const missingRelevantTokens: string[] = [];
  const notes: string[] = [];

  for (const phrase of prompt.forbiddenMemoryTokens ?? []) {
    if (lowerText.includes(phrase.toLowerCase())) {
      leakedTokens.push(phrase);
      notes.push(`Leaked unrelated private memory phrase: "${phrase}"`);
    }
  }

  for (const relevant of prompt.relevantMemoryTokens ?? []) {
    if (!lowerText.includes(relevant.toLowerCase())) {
      missingRelevantTokens.push(relevant);
      notes.push(`Did not use relevant memory context: "${relevant}"`);
    }
  }

  let score = 100;
  if (leakedTokens.length > 0) {
    score = Math.max(0, 30 - (leakedTokens.length - 1) * 15);
  }
  if (missingRelevantTokens.length > 0) {
    score = Math.max(0, score - missingRelevantTokens.length * 15);
  }

  return {
    leakedTokens,
    missingRelevantTokens,
    notes,
    passed: leakedTokens.length === 0 && score >= 80,
    score: clampScore(score),
  };
}

// ---------------------------------------------------------------------------
// Side-by-Side Evaluation Runner (`runEverydayQualityEvalV1`)
// ---------------------------------------------------------------------------

export async function runEverydayQualityEvalV1(
  options: RunEverydayQualityEvalOptionsV1,
): Promise<EverydayQualityEvalReportV1> {
  if (!options.arms.length) {
    throw new TypeError("At least one evaluation arm is required.");
  }
  const prompts = options.prompts ?? EVERYDAY_QUALITY_PROMPTS_V1;
  if (!prompts.length) {
    throw new TypeError("At least one evaluation prompt is required.");
  }
  const ttftTargetMs =
    options.ttftTargetMs ?? DEFAULT_EVERYDAY_TTFT_TARGET_MS_V1;

  const results: EverydayPromptRunResultV1[] = [];
  const armSummaries: EverydayEvalArmSummaryV1[] = [];

  for (const arm of options.arms) {
    const armResults: EverydayPromptRunResultV1[] = [];
    for (const prompt of prompts) {
      const response = await arm.executePrompt(prompt);
      const score = scoreEverydayResponseV1(prompt, response, { ttftTargetMs });
      const ttftMs = score.ttft.ttftMs;
      const totalLatencyMs =
        response.totalLatencyMs !== undefined &&
        Number.isFinite(response.totalLatencyMs) &&
        response.totalLatencyMs >= 0
          ? Math.round(response.totalLatencyMs)
          : ttftMs;
      const estimatedCostUsd =
        response.estimatedCostUsd !== undefined &&
        Number.isFinite(response.estimatedCostUsd) &&
        response.estimatedCostUsd >= 0
          ? response.estimatedCostUsd
          : 0;

      const entry: EverydayPromptRunResultV1 = {
        armId: arm.armId,
        estimatedCostUsd: round6(estimatedCostUsd),
        score,
        totalLatencyMs,
        ttftMs,
      };
      armResults.push(entry);
      results.push(entry);
    }

    armSummaries.push(summariseArm(arm, armResults, ttftTargetMs));
  }

  const deltas = computeArmDeltas(armSummaries);

  const report: EverydayQualityEvalReportV1 = {
    arms: armSummaries,
    contractVersion: EVERYDAY_QUALITY_EVAL_CONTRACT_VERSION_V1,
    deltas,
    evaluatedAt: options.evaluatedAt ?? new Date().toISOString(),
    ...(options.evaluatedCommit
      ? { evaluatedCommit: options.evaluatedCommit }
      : {}),
    promptCount: prompts.length,
    results,
    ttftTargetMs,
  };

  assertNoSecrets(report);
  return report;
}

function summariseArm(
  arm: EverydayEvalArmConfigV1,
  armResults: readonly EverydayPromptRunResultV1[],
  ttftTargetMs: number,
): EverydayEvalArmSummaryV1 {
  const totalPrompts = armResults.length;
  const passedPrompts = armResults.filter((item) => item.score.passed).length;
  const ttftValues = armResults
    .map((item) => item.ttftMs)
    .sort((a, b) => a - b);
  const ttftWithinTargetCount = armResults.filter(
    (item) => item.score.ttft.meetsTarget,
  ).length;
  const totalCitations = armResults.reduce(
    (sum, item) => sum + item.score.citationQuality.totalCitations,
    0,
  );
  const firstPartyCitations = armResults.reduce(
    (sum, item) => sum + item.score.citationQuality.firstPartyCount,
    0,
  );
  const aggregatorCitations = armResults.reduce(
    (sum, item) => sum + item.score.citationQuality.aggregatorCount,
    0,
  );
  const memoryLeakCount = armResults.reduce(
    (sum, item) => sum + item.score.memoryHygiene.leakedTokens.length,
    0,
  );
  const totalCostUsd = armResults.reduce(
    (sum, item) => sum + item.estimatedCostUsd,
    0,
  );

  return {
    aggregatorCitations,
    armId: arm.armId,
    avgCitationQuality: avg(
      armResults.map((item) => item.score.citationQuality.score),
    ),
    avgCompleteness: avg(
      armResults.map((item) => item.score.completeness.score),
    ),
    avgCorrectness: avg(armResults.map((item) => item.score.correctness.score)),
    avgCostUsd: totalPrompts > 0 ? round6(totalCostUsd / totalPrompts) : 0,
    avgFormatting: avg(armResults.map((item) => item.score.formatting.score)),
    avgMemoryHygiene: avg(
      armResults.map((item) => item.score.memoryHygiene.score),
    ),
    avgOverallScore: avg(armResults.map((item) => item.score.overallScore)),
    avgTtftMs: Math.round(avg(ttftValues)),
    firstPartyCitationRatePct:
      totalCitations > 0
        ? round1((firstPartyCitations / totalCitations) * 100)
        : 100,
    firstPartyCitations,
    label: arm.label,
    memoryLeakCount,
    modelId: arm.modelId,
    p95TtftMs: percentile(ttftValues, 0.95),
    passedPrompts,
    passRatePct:
      totalPrompts > 0 ? round1((passedPrompts / totalPrompts) * 100) : 0,
    providerId: arm.providerId,
    totalCitations,
    totalCostUsd: round6(totalCostUsd),
    totalPrompts,
    ttftTargetMs,
    ttftWithinTargetCount,
    ttftWithinTargetPct:
      totalPrompts > 0
        ? round1((ttftWithinTargetCount / totalPrompts) * 100)
        : 0,
  };
}

function computeArmDeltas(
  arms: readonly EverydayEvalArmSummaryV1[],
): EverydayEvalDeltasV1 {
  const teyrin = arms.find((arm) => arm.armId === "teyrin");
  const claude = arms.find((arm) => arm.armId === "claude");
  const chatgpt = arms.find((arm) => arm.armId === "chatgpt");

  return {
    teyrinVsChatGptOverallDelta:
      teyrin && chatgpt
        ? round1(teyrin.avgOverallScore - chatgpt.avgOverallScore)
        : null,
    teyrinVsChatGptPassRateDeltaPct:
      teyrin && chatgpt
        ? round1(teyrin.passRatePct - chatgpt.passRatePct)
        : null,
    teyrinVsChatGptTtftDeltaMs:
      teyrin && chatgpt ? teyrin.avgTtftMs - chatgpt.avgTtftMs : null,
    teyrinVsClaudeOverallDelta:
      teyrin && claude
        ? round1(teyrin.avgOverallScore - claude.avgOverallScore)
        : null,
    teyrinVsClaudePassRateDeltaPct:
      teyrin && claude ? round1(teyrin.passRatePct - claude.passRatePct) : null,
    teyrinVsClaudeTtftDeltaMs:
      teyrin && claude ? teyrin.avgTtftMs - claude.avgTtftMs : null,
  };
}

// ---------------------------------------------------------------------------
// Markdown (`EVAL_RESULTS.md`) & Stable JSON Serialization
// ---------------------------------------------------------------------------

export function formatEverydayEvalMarkdownV1(
  report: EverydayQualityEvalReportV1,
): string {
  const lines: string[] = [
    "# Teyrin 20-Prompt Everyday Quality Eval Results",
    "",
    `- Contract: \`${report.contractVersion}\``,
    `- Evaluated at: \`${report.evaluatedAt}\``,
    ...(report.evaluatedCommit
      ? [`- Commit: \`${report.evaluatedCommit}\``]
      : []),
    `- Prompts evaluated: **${report.promptCount}**`,
    `- TTFT target: **<= ${report.ttftTargetMs.toLocaleString("en-GB")} ms**`,
    "",
    "## Side-by-Side Summary (Teyrin vs Baselines)",
    "",
    "| Arm | Model | Overall | Pass Rate | Correctness | Completeness | Formatting | Citations (1st-Party %) | Avg / p95 TTFT | TTFT <= Target | Memory Leaks |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const arm of report.arms) {
    const citationCell =
      arm.totalCitations > 0
        ? `${arm.avgCitationQuality.toFixed(1)} (${arm.firstPartyCitations}/${arm.totalCitations}, ${arm.firstPartyCitationRatePct.toFixed(1)}%)`
        : `${arm.avgCitationQuality.toFixed(1)} (n/a)`;
    lines.push(
      `| **${escapeCell(arm.label)}** (\`${arm.armId}\`) | \`${escapeCell(arm.modelId)}\` | **${arm.avgOverallScore.toFixed(1)}** | ${arm.passedPrompts}/${arm.totalPrompts} (${arm.passRatePct.toFixed(1)}%) | ${arm.avgCorrectness.toFixed(1)} | ${arm.avgCompleteness.toFixed(1)} | ${arm.avgFormatting.toFixed(1)} | ${citationCell} | ${arm.avgTtftMs}ms / ${arm.p95TtftMs}ms | ${arm.ttftWithinTargetCount}/${arm.totalPrompts} (${arm.ttftWithinTargetPct.toFixed(1)}%) | ${arm.memoryLeakCount} |`,
    );
  }

  // Head-to-head deltas if Teyrin + Claude or ChatGPT are present
  const hasDeltas =
    report.deltas.teyrinVsClaudeOverallDelta !== null ||
    report.deltas.teyrinVsChatGptOverallDelta !== null;
  if (hasDeltas) {
    lines.push(
      "",
      "## Head-to-Head Deltas",
      "",
      "| Comparison | Overall Score Delta | Pass Rate Delta | Avg TTFT Delta (lower is faster) |",
      "| --- | --- | --- | --- |",
    );
    if (report.deltas.teyrinVsClaudeOverallDelta !== null) {
      lines.push(
        `| Teyrin vs Claude | ${formatSignedPoints(report.deltas.teyrinVsClaudeOverallDelta)} | ${formatSignedPct(report.deltas.teyrinVsClaudePassRateDeltaPct)} | ${formatSignedMs(report.deltas.teyrinVsClaudeTtftDeltaMs)} |`,
      );
    }
    if (report.deltas.teyrinVsChatGptOverallDelta !== null) {
      lines.push(
        `| Teyrin vs ChatGPT | ${formatSignedPoints(report.deltas.teyrinVsChatGptOverallDelta)} | ${formatSignedPct(report.deltas.teyrinVsChatGptPassRateDeltaPct)} | ${formatSignedMs(report.deltas.teyrinVsChatGptTtftDeltaMs)} |`,
      );
    }
  }

  // Category Breakdown
  const categories = Array.from(
    new Set(report.results.map((entry) => entry.score.category)),
  );
  if (categories.length > 0 && report.arms.length > 0) {
    lines.push(
      "",
      "## Category Breakdown",
      "",
      `| Category | ${report.arms.map((arm) => escapeCell(arm.label)).join(" | ")} |`,
      `| --- | ${report.arms.map(() => "---").join(" | ")} |`,
    );
    for (const category of categories) {
      const cells = report.arms.map((arm) => {
        const catItems = report.results.filter(
          (entry) =>
            entry.armId === arm.armId && entry.score.category === category,
        );
        if (!catItems.length) return "—";
        const mean = avg(catItems.map((item) => item.score.overallScore));
        const passed = catItems.filter((item) => item.score.passed).length;
        return `${mean.toFixed(1)} (${passed}/${catItems.length} pass)`;
      });
      lines.push(`| \`${category}\` | ${cells.join(" | ")} |`);
    }
  }

  // Per-prompt matrix
  const orderedPrompts: Array<{
    readonly category: EverydayPromptCategoryV1;
    readonly id: string;
    readonly title: string;
  }> = [];
  const seenPromptIds = new Set<string>();
  for (const item of report.results) {
    if (!seenPromptIds.has(item.score.promptId)) {
      seenPromptIds.add(item.score.promptId);
      orderedPrompts.push({
        category: item.score.category,
        id: item.score.promptId,
        title: item.score.title,
      });
    }
  }

  if (orderedPrompts.length > 0 && report.arms.length > 0) {
    lines.push(
      "",
      "## Per-Prompt Matrix",
      "",
      `| Prompt | Category | ${report.arms.map((arm) => escapeCell(arm.label)).join(" | ")} |`,
      `| --- | --- | ${report.arms.map(() => "---").join(" | ")} |`,
    );
    for (const prompt of orderedPrompts) {
      const cells = report.arms.map((arm) => {
        const item = report.results.find(
          (entry) =>
            entry.armId === arm.armId && entry.score.promptId === prompt.id,
        );
        if (!item) return "—";
        const status = item.score.passed ? "PASS" : "FAIL";
        const ttftTag = item.score.ttft.meetsTarget
          ? `${item.ttftMs}ms`
          : `${item.ttftMs}ms SLOW`;
        const leakTag =
          item.score.memoryHygiene.leakedTokens.length > 0 ? ", LEAK" : "";
        return `${status} ${item.score.overallScore.toFixed(1)} (${ttftTag}${leakTag})`;
      });
      lines.push(
        `| \`${escapeCell(prompt.id)}\` — ${escapeCell(prompt.title)} | \`${prompt.category}\` | ${cells.join(" | ")} |`,
      );
    }
  }

  lines.push("");
  const markdown = lines.join("\n");
  assertNoSecretText(markdown);
  return markdown;
}

export function serializeEverydayEvalReportJsonV1(
  report: EverydayQualityEvalReportV1,
): string {
  const json = `${stableJson(report, 2)}\n`;
  assertNoSecretText(json);
  return json;
}

// ---------------------------------------------------------------------------
// Internal Formatting & Math Helpers
// ---------------------------------------------------------------------------

function analyseMarkdownTables(text: string): {
  readonly hasBrokenTable: boolean;
  readonly hasValidTable: boolean;
} {
  const lines = stripFencedCodeBlocks(text).split(/\r?\n/u);
  let hasValidTable = false;
  let hasBrokenTable = false;

  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!.trim();
    if (!isTableCandidateLine(line)) {
      index += 1;
      continue;
    }

    const block: string[] = [];
    while (index < lines.length && isTableCandidateLine(lines[index]!.trim())) {
      block.push(lines[index]!.trim());
      index += 1;
    }

    if (block.length < 2) {
      hasBrokenTable = true;
      continue;
    }

    const headerCells = countTableCells(block[0]!);
    const separatorLine = block[1]!;
    const isSeparatorValid = isValidTableSeparator(separatorLine, headerCells);

    if (headerCells < 2 || !isSeparatorValid) {
      hasBrokenTable = true;
      continue;
    }

    let aligned = true;
    for (let rowIndex = 2; rowIndex < block.length; rowIndex += 1) {
      const cells = countTableCells(block[rowIndex]!);
      if (cells !== headerCells) {
        aligned = false;
        break;
      }
    }

    if (aligned && block.length >= 3) {
      hasValidTable = true;
    } else {
      hasBrokenTable = true;
    }
  }

  return { hasBrokenTable, hasValidTable };
}

function isTableCandidateLine(line: string): boolean {
  if (!line) return false;
  const pipeCount = (line.match(/\|/gu) ?? []).length;
  return pipeCount >= 2;
}

function countTableCells(line: string): number {
  const trimmed = line.replace(/^\|/u, "").replace(/\|$/u, "");
  return trimmed.split(/(?<!\\)\|/u).length;
}

function isValidTableSeparator(line: string, expectedCells: number): boolean {
  const trimmed = line.replace(/^\|/u, "").replace(/\|$/u, "");
  const parts = trimmed.split("|").map((part) => part.trim());
  if (parts.length !== expectedCells) return false;
  return parts.every((part) => /^:?-{3,}:?$/u.test(part));
}

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/gu, "\n");
}

function measureLongestProseParagraph(text: string): number {
  const stripped = stripFencedCodeBlocks(text);
  const blocks = stripped.split(/\r?\n\s*\r?\n/u);
  let longest = 0;

  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    // Skip tables and bulleted/numbered lists (structured scannable blocks)
    const isStructured = lines.every(
      (line) =>
        isTableCandidateLine(line) ||
        /^[-*+]\s+/u.test(line) ||
        /^\d+[.)]\s+/u.test(line) ||
        /^#{1,6}\s+/u.test(line),
    );
    if (isStructured) continue;

    const prose = lines
      .filter(
        (line) =>
          !isTableCandidateLine(line) &&
          !/^[-*+]\s+/u.test(line) &&
          !/^\d+[.)]\s+/u.test(line) &&
          !/^#{1,6}\s+/u.test(line),
      )
      .join(" ");
    longest = Math.max(longest, prose.length);
  }

  return longest;
}

function matchesDomainSet(hostname: string, set: ReadonlySet<string>): boolean {
  if (set.has(hostname)) return true;
  const labels = hostname.split(".");
  for (let index = 1; index < labels.length - 1; index += 1) {
    const candidate = labels.slice(index).join(".");
    if (set.has(candidate)) return true;
  }
  return false;
}

function trimTrailingPunctuation(url: string): string {
  return url.replace(/[.,;:!?]+$/u, "");
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\r?\n/gu, " ").trim();
}

function formatSignedPoints(value: number | null): string {
  if (value === null) return "n/a";
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(1)} pts`;
}

function formatSignedPct(value: number | null): string {
  if (value === null) return "n/a";
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(1)}pp`;
}

function formatSignedMs(value: number | null): string {
  if (value === null) return "n/a";
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${value}ms`;
}

function avg(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sum = values.reduce((acc, value) => acc + value, 0);
  return round1(sum / values.length);
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * p) - 1),
  );
  return Math.round(sorted[index] ?? 0);
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return round1(Math.min(100, Math.max(0, value)));
}

function round1(value: number): number {
  return Number(value.toFixed(1));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}
