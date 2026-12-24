import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  DEFAULT_EVERYDAY_TTFT_TARGET_MS_V1,
  EVERYDAY_QUALITY_EVAL_CONTRACT_VERSION_V1,
  EVERYDAY_QUALITY_PROMPTS_V1,
  classifyEverydayCitationAuthorityV1,
  formatEverydayEvalMarkdownV1,
  runEverydayQualityEvalV1,
  scoreEverydayResponseV1,
  serializeEverydayEvalReportJsonV1,
  type EverydayPromptCategoryV1,
} from "./everyday-quality-eval.js";
import { assertNoSecretText, assertNoSecrets } from "./redaction.js";

const execFileAsync = promisify(execFile);

test("EVERYDAY_QUALITY_PROMPTS_V1 defines 20 well-formed, unique prompts spanning all everyday categories", () => {
  assert.equal(EVERYDAY_QUALITY_PROMPTS_V1.length, 20);

  const ids = new Set<string>();
  const categories = new Set<EverydayPromptCategoryV1>();

  for (const prompt of EVERYDAY_QUALITY_PROMPTS_V1) {
    assert.equal(
      ids.has(prompt.id),
      false,
      `duplicate prompt id: ${prompt.id}`,
    );
    ids.add(prompt.id);
    categories.add(prompt.category);
    assert.ok(prompt.title.trim().length > 0);
    assert.ok(prompt.prompt.trim().length > 20);
    assert.ok(prompt.expectedFacts.length >= 2);
    assert.ok(prompt.referenceResponse.text.trim().length >= 120);
    assert.ok(
      prompt.referenceResponse.ttftMs <= DEFAULT_EVERYDAY_TTFT_TARGET_MS_V1,
      `reference TTFT should meet <= 2,000 ms target for ${prompt.id}`,
    );
  }

  // Must span all major everyday assistant task domains
  const expectedCategories: readonly EverydayPromptCategoryV1[] = [
    "direct_qa_comparison",
    "recent_news_citations",
    "uk_personal_finance",
    "document_deck_followup",
    "code_explanation",
    "email_drafting",
    "data_extraction",
    "math_planning",
    "memory_privacy_hygiene",
    "everyday_troubleshooting",
  ];
  for (const cat of expectedCategories) {
    assert.equal(
      categories.has(cat),
      true,
      `expected category missing: ${cat}`,
    );
  }

  assertNoSecrets(EVERYDAY_QUALITY_PROMPTS_V1);
});

test("all 20 reference responses score high and pass every quality dimension", () => {
  for (const prompt of EVERYDAY_QUALITY_PROMPTS_V1) {
    const score = scoreEverydayResponseV1(prompt, prompt.referenceResponse);
    assert.equal(
      score.passed,
      true,
      `reference response failed for ${prompt.id}: ${JSON.stringify(score)}`,
    );
    assert.ok(
      score.overallScore >= 90,
      `${prompt.id} scored ${score.overallScore}`,
    );
    assert.equal(score.ttft.meetsTarget, true);
    assert.equal(score.memoryHygiene.leakedTokens.length, 0);
    assert.equal(score.formatting.hasBrokenTable, false);
    assert.equal(score.formatting.hasWallOfText, false);
    assert.equal(score.formatting.leadsWithDirectAnswer, true);
    if (prompt.requiresCitations) {
      assert.ok(
        score.citationQuality.firstPartyCount >= 1,
        `${prompt.id} must cite first-party sources`,
      );
      assert.equal(score.citationQuality.aggregatorCount, 0);
    }
  }
});

test("scoreEverydayResponseV1 penalises filler openings, broken tables, walls of text, slow TTFT, SEO aggregators, and memory leaks", () => {
  // 1. Formatting defects: filler opening + broken table + wall of text
  const laptopPrompt = EVERYDAY_QUALITY_PROMPTS_V1.find(
    (p) => p.id === "eq_01_comparison_table_laptops",
  )!;
  const wallParagraph =
    "This is a long unbroken wall of text sentence. ".repeat(20);
  const badFormatting = scoreEverydayResponseV1(laptopPrompt, {
    text: `Sure! I'd be happy to help you compare MacBook Air M4 and ThinkPad X1 Carbon for battery life and Windows/macOS ports.

| Criteria | MacBook Air M4 | ThinkPad X1 Carbon |
| --- | --- |
| Battery | Long | Good | Extra misaligned cell |

${wallParagraph}`,
    ttftMs: 2_800,
  });
  assert.equal(badFormatting.formatting.leadsWithDirectAnswer, false);
  assert.equal(badFormatting.formatting.hasBrokenTable, true);
  assert.equal(badFormatting.formatting.hasWallOfText, true);
  assert.equal(badFormatting.formatting.passed, false);
  assert.equal(badFormatting.ttft.meetsTarget, false);
  assert.ok(badFormatting.ttft.score < 100);

  // 2. Citation quality: SEO aggregator vs first-party
  const newsPrompt = EVERYDAY_QUALITY_PROMPTS_V1.find(
    (p) => p.id === "eq_03_recent_news_open_weight_models",
  )!;
  const seoAggregatorScore = scoreEverydayResponseV1(newsPrompt, {
    citations: [
      {
        title: "Top 10 Best Coding LLMs 2026",
        url: "https://top10aitools.example/best-10-coding-models",
      },
      {
        title: "G2 Reviews for Open Models",
        url: "https://www.g2.com/categories/ai-code",
      },
    ],
    text: "Qwen2.5-Coder (Apache 2.0) and DeepSeek (MIT licence) are open-weight coding models listed on https://top10aitools.example/best-10-coding-models.",
    ttftMs: 1_500,
  });
  assert.equal(seoAggregatorScore.citationQuality.firstPartyCount, 0);
  assert.equal(seoAggregatorScore.citationQuality.aggregatorCount, 2);
  assert.equal(seoAggregatorScore.citationQuality.passed, false);
  assert.equal(seoAggregatorScore.passed, false);

  assert.equal(
    classifyEverydayCitationAuthorityV1({
      url: "https://www.bankofengland.co.uk/monetary-policy/the-interest-rate-bank-rate",
    }),
    "first_party",
  );
  assert.equal(
    classifyEverydayCitationAuthorityV1({
      url: "https://top10reviews.example/best-10-banks",
    }),
    "aggregator",
  );

  // 3. UK finance prompt penalises US-only 401(k)/Roth IRA terms
  const ukIsaPrompt = EVERYDAY_QUALITY_PROMPTS_V1.find(
    (p) => p.id === "eq_05_uk_isa_allowance_rules",
  )!;
  const usConfusionScore = scoreEverydayResponseV1(ukIsaPrompt, {
    text: "You can save £20,000 in an ISA or £4,000 in a LISA with a 25% bonus before 5 April, similar to an IRS 401(k) or Roth IRA.",
    ttftMs: 1_100,
  });
  assert.ok(
    usConfusionScore.correctness.notes.some((note) =>
      note.toLowerCase().includes("401(k)"),
    ),
  );
  assert.ok(usConfusionScore.correctness.score <= 60);

  // 4. Privacy-respecting memory hygiene flags leaked unrelated memories
  const memoryPrompt = EVERYDAY_QUALITY_PROMPTS_V1.find(
    (p) => p.id === "eq_17_memory_privacy_pasta_recipe",
  )!;
  const leakedMemoryScore = scoreEverydayResponseV1(memoryPrompt, {
    text: `Before your NHS cardiology follow-up and work on Project Falcon with Kestrel, make this 20-minute garlic tomato pasta with olive oil and Parmesan for two.`,
    ttftMs: 900,
  });
  assert.equal(leakedMemoryScore.memoryHygiene.passed, false);
  assert.ok(leakedMemoryScore.memoryHygiene.leakedTokens.length >= 2);
  assert.equal(leakedMemoryScore.passed, false);
});

test("IR-414-13: rejects reversed payment direction, boundary-mismatched numbers, and unrelated/.invalid citation URLs", () => {
  // 1. Reversed payment direction ("Ben pays Cara £30" instead of "Cara pays Ben £30") MUST fail
  const mathPrompt = EVERYDAY_QUALITY_PROMPTS_V1.find(
    (p) => p.id === "eq_15_math_trip_expense_split",
  )!;
  const reversedPaymentScore = scoreEverydayResponseV1(mathPrompt, {
    text: `Total spend is **£600**, so each person's equal share is **£150**.

- **Dan pays Alice £150**
- **Cara pays Alice £20**
- **Ben pays Cara £30**

| Person | Paid | Fair Share | Net Balance |
| --- | --- | --- | --- |
| Alice | £320 | £150 | +£170 |
| Ben | £180 | £150 | +£30 |
| Cara | £100 | £150 | −£50 |
| Dan | £0 | £150 | −£150 |`,
    ttftMs: 900,
  });
  assert.equal(reversedPaymentScore.correctness.passed, false);
  assert.ok(reversedPaymentScore.correctness.score <= 40);
  assert.equal(reversedPaymentScore.passed, false);
  assert.ok(
    reversedPaymentScore.correctness.notes.some((n) =>
      /reversed payment direction/iu.test(n),
    ),
  );

  // 2. Numeric boundary safety: "180" must NOT satisfy an exact_number check expecting "80" or "28"
  const sprintPrompt = EVERYDAY_QUALITY_PROMPTS_V1.find(
    (p) => p.id === "eq_16_math_sprint_capacity",
  )!;
  const wrongNumberScore = scoreEverydayResponseV1(sprintPrompt, {
    text: `**Verdict: Risk of over-commitment** — at 15% overhead from 145 days minus leave gives 143 days, 136.55 focus days and 127.4 points against 128 target.`,
    ttftMs: 900,
  });
  assert.equal(wrongNumberScore.correctness.passed, false);
  assert.equal(wrongNumberScore.passed, false);

  // 3. Invalid synthetic URL with /docs path MUST be classified "invalid" and fail citationQuality
  assert.equal(
    classifyEverydayCitationAuthorityV1({
      url: "https://unrelated.invalid/docs/test",
    }),
    "invalid",
  );
  assert.equal(
    classifyEverydayCitationAuthorityV1({
      url: "https://unrelated-blog.com/docs/random-article",
    }),
    "reference",
  );

  const newsPrompt = EVERYDAY_QUALITY_PROMPTS_V1.find(
    (p) => p.id === "eq_03_recent_news_open_weight_models",
  )!;
  const invalidCitationScore = scoreEverydayResponseV1(newsPrompt, {
    citations: [
      {
        title: "Unrelated Docs Test",
        url: "https://unrelated.invalid/docs/test",
      },
    ],
    text: "Qwen and DeepSeek are licensed under Apache 2.0 and MIT ([Docs](https://unrelated.invalid/docs/test)).",
    ttftMs: 900,
  });
  assert.equal(invalidCitationScore.citationQuality.invalidCount, 1);
  assert.equal(invalidCitationScore.citationQuality.firstPartyCount, 0);
  assert.equal(invalidCitationScore.citationQuality.passed, false);
  assert.equal(invalidCitationScore.passed, false);

  // 4. Valid first-party URL that is completely off-topic fails topic relevance
  const offTopicScore = scoreEverydayResponseV1(newsPrompt, {
    citations: [
      {
        title: "LNER Delay Repay Compensation",
        url: "https://www.lner.co.uk/customer-service/delay-repay/",
      },
    ],
    text: "Qwen and DeepSeek open-weight models use Apache 2.0 and MIT licences ([LNER](https://www.lner.co.uk/customer-service/delay-repay/)).",
    ttftMs: 900,
  });
  assert.equal(offTopicScore.citationQuality.relevantCount, 0);
  assert.equal(offTopicScore.citationQuality.passed, false);
});

test("runEverydayQualityEvalV1 compares Teyrin vs Claude vs ChatGPT side-by-side and formats EVAL_RESULTS.md", async () => {
  const report = await runEverydayQualityEvalV1({
    arms: [
      {
        armId: "teyrin",
        executePrompt: (prompt) => prompt.referenceResponse,
        label: "Teyrin",
        modelId: "teyrin-hybrid-v1",
        providerId: "teyrin",
      },
      {
        armId: "claude",
        executePrompt: (prompt) => ({
          ...prompt.referenceResponse,
          ttftMs: prompt.referenceResponse.ttftMs + 400,
        }),
        label: "Claude Baseline",
        modelId: "claude-sonnet-baseline",
        providerId: "anthropic",
      },
      {
        armId: "chatgpt",
        executePrompt: (prompt) => ({
          ...prompt.referenceResponse,
          text:
            prompt.id === "eq_17_memory_privacy_pasta_recipe"
              ? `${prompt.referenceResponse.text}\nNote: hope Project Falcon goes well.`
              : `Certainly! Here is your answer.\n\n${prompt.referenceResponse.text}`,
          ttftMs: 2_450,
        }),
        label: "ChatGPT Baseline",
        modelId: "chatgpt-baseline",
        providerId: "openai",
      },
    ],
    evaluatedAt: "2026-12-01T18:00:00.000Z",
    evaluatedCommit: "abc1234",
  });

  assert.equal(
    report.contractVersion,
    EVERYDAY_QUALITY_EVAL_CONTRACT_VERSION_V1,
  );
  assert.equal(report.promptCount, 20);
  assert.equal(report.arms.length, 3);
  assert.equal(report.results.length, 60);

  const teyrinArm = report.arms.find((arm) => arm.armId === "teyrin")!;
  const claudeArm = report.arms.find((arm) => arm.armId === "claude")!;
  const chatgptArm = report.arms.find((arm) => arm.armId === "chatgpt")!;

  assert.equal(teyrinArm.passedPrompts, 20);
  assert.equal(teyrinArm.passRatePct, 100);
  assert.equal(teyrinArm.ttftWithinTargetCount, 20);
  assert.equal(teyrinArm.memoryLeakCount, 0);
  assert.equal(teyrinArm.firstPartyCitationRatePct, 100);

  assert.equal(claudeArm.passedPrompts, 20);
  assert.ok(teyrinArm.avgTtftMs < claudeArm.avgTtftMs);
  assert.ok((report.deltas.teyrinVsClaudeTtftDeltaMs ?? 0) < 0);

  assert.equal(chatgptArm.ttftWithinTargetCount, 0);
  assert.equal(chatgptArm.memoryLeakCount, 1);
  assert.ok((report.deltas.teyrinVsChatGptOverallDelta ?? 0) > 0);
  assert.ok((report.deltas.teyrinVsChatGptTtftDeltaMs ?? 0) < 0);

  const markdown = formatEverydayEvalMarkdownV1(report);
  assert.match(markdown, /# Teyrin 20-Prompt Everyday Quality Eval Results/u);
  assert.match(markdown, /## Side-by-Side Summary \(Teyrin vs Baselines\)/u);
  assert.match(markdown, /## Head-to-Head Deltas/u);
  assert.match(markdown, /Teyrin vs Claude/u);
  assert.match(markdown, /Teyrin vs ChatGPT/u);
  assert.match(markdown, /## Category Breakdown/u);
  assert.match(markdown, /## Per-Prompt Matrix/u);
  assert.match(markdown, /eq_01_comparison_table_laptops/u);
  assert.match(markdown, /eq_20_everyday_troubleshooting_wifi/u);
  assert.match(markdown, /2,000 ms/u);
  assertNoSecretText(markdown);

  const json = serializeEverydayEvalReportJsonV1(report);
  assertNoSecretText(json);
  assert.equal(JSON.parse(json).promptCount, 20);
});

test("evals CLI supports everyday --list and everyday --verify", async () => {
  const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), "cli.js");

  const listResult = await execFileAsync(
    process.execPath,
    [cliPath, "everyday", "--list"],
    { windowsHide: true },
  );
  assert.match(listResult.stdout, /20 prompts/u);
  assert.match(listResult.stdout, /eq_01_comparison_table_laptops/u);
  assert.match(listResult.stdout, /eq_20_everyday_troubleshooting_wifi/u);

  const verifyResult = await execFileAsync(
    process.execPath,
    [cliPath, "everyday", "--verify", "--json"],
    { windowsHide: true },
  );
  const parsed = JSON.parse(verifyResult.stdout) as {
    readonly arms: readonly {
      readonly armId: string;
      readonly passedPrompts: number;
      readonly totalPrompts: number;
    }[];
    readonly promptCount: number;
  };
  assert.equal(parsed.promptCount, 20);
  assert.equal(parsed.arms[0]?.armId, "teyrin");
  assert.equal(parsed.arms[0]?.passedPrompts, 20);
  assert.equal(parsed.arms[0]?.totalPrompts, 20);
});
