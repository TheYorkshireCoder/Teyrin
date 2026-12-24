import assert from "node:assert/strict";
import test from "node:test";

import {
  planDeveloperSources,
  type DeveloperSourceCandidateV1,
} from "../src/main/developer-source-planner.js";

function candidate(
  overrides: Partial<DeveloperSourceCandidateV1> &
    Pick<DeveloperSourceCandidateV1, "provider">,
): DeveloperSourceCandidateV1 {
  return {
    classification: "internal",
    displayName: `${overrides.provider} source`,
    eligible: true,
    grantId: `grant_${overrides.provider}`,
    ...overrides,
  };
}

const all: readonly DeveloperSourceCandidateV1[] = [
  candidate({ displayName: "TheYorkshireCoder/Teyrin", provider: "github" }),
  candidate({ displayName: "teyrin-db", provider: "supabase" }),
  candidate({ displayName: "teyrin-edge", provider: "cloudflare" }),
  candidate({ displayName: "teyrin-api", provider: "sentry" }),
];

test("a question reaches the sources it is actually about", () => {
  const plan = planDeveloperSources({
    candidates: all,
    prompt: "Why is checkout throwing a 500 in production?",
    requestCeiling: "confidential",
  });

  const providers = plan.selected.map((item) => item.provider).sort();
  // "500" and "production" are about runtime and deployment; nobody named
  // Sentry or Cloudflare.
  assert.deepEqual(providers, ["cloudflare", "sentry"]);
  assert.equal(plan.summary.startsWith("Using "), true);
  assert.equal(
    plan.omissions.some(
      (item) =>
        item.provider === "supabase" &&
        /did not appear to be about it/.test(item.reason),
    ),
    true,
  );
});

test("a narrow question does not drag in unrelated sources", () => {
  const plan = planDeveloperSources({
    candidates: all,
    prompt: "What columns does the migration add to the orders table?",
    requestCeiling: "confidential",
  });

  assert.deepEqual(
    plan.selected.map((item) => item.provider),
    ["supabase"],
  );
  assert.equal(plan.omissions.length, 3);
});

test("classification and eligibility gate a source before relevance does", () => {
  const plan = planDeveloperSources({
    candidates: [
      candidate({
        classification: "restricted",
        displayName: "secret-repo",
        provider: "github",
      }),
      candidate({
        displayName: "stale-db",
        eligible: false,
        provider: "supabase",
      }),
    ],
    // Both are plainly relevant to this prompt, so only the gates can exclude
    // them.
    prompt: "Review the repository code and the database schema.",
    requestCeiling: "internal",
  });

  assert.equal(plan.selected.length, 0);
  assert.equal(
    plan.omissions.some((item) =>
      /above what this request may carry/.test(item.reason),
    ),
    true,
  );
  assert.equal(
    plan.omissions.some((item) => /no longer current/.test(item.reason)),
    true,
  );
  assert.equal(plan.summary, "No connected source matched this question.");
});

test("an open-ended question starts from the code rather than nothing", () => {
  const plan = planDeveloperSources({
    candidates: all,
    // No keyword matches any provider's subject matter.
    prompt: "Why did that happen?",
    requestCeiling: "confidential",
  });

  assert.deepEqual(
    plan.selected.map((item) => item.provider),
    ["github"],
  );
  assert.equal(
    plan.omissions.some(
      (item) => item.displayName === "TheYorkshireCoder/Teyrin",
    ),
    false,
    "a source that was selected must not also be reported as omitted",
  );
});

test("planning is deterministic and bounded", () => {
  const many = [
    ...all,
    candidate({ displayName: "notes", provider: "notion" }),
    candidate({ displayName: "mail", provider: "microsoft" }),
  ];
  const prompt =
    "Review the pull request against the spec, the schema, the deployment and the errors in my email.";

  const first = planDeveloperSources({
    candidates: many,
    prompt,
    requestCeiling: "confidential",
  });
  const second = planDeveloperSources({
    candidates: [...many].reverse(),
    prompt,
    requestCeiling: "confidential",
  });

  assert.deepEqual(first, second, "grant order must not change the plan");
  assert.equal(first.selected.length, 4, "one question is capped at 4 sources");
  assert.equal(
    first.omissions.some((item) => /already selected enough/.test(item.reason)),
    true,
  );
});

test("a workspace with no connected sources says so plainly", () => {
  const plan = planDeveloperSources({
    candidates: [],
    prompt: "Why is checkout failing?",
    requestCeiling: "internal",
  });
  assert.deepEqual(plan.selected, []);
  assert.equal(plan.summary, "No sources are connected to this workspace.");
});
