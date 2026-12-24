import assert from "node:assert/strict";
import test from "node:test";

import {
  approvePreparedEvidencePlan,
  declinePreparedEvidencePlan,
  prepareEvidencePlan,
  requestsPublicComparison,
  suppressWebForClassification,
  suppressWebForRepositoryReview,
} from "../src/main/evidence-planner.js";

const configured = ["tavily"] as const;

test("ordinary chat searches automatically when public research is available", () => {
  const stable = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "auto",
    preference: "automatic",
    prompt: "Help me write a kind birthday message",
  });
  assert.equal(stable.decision.publicWeb, "search");
  const fresh = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "auto",
    preference: "automatic",
    prompt: "What is the latest Electron release?",
  });
  assert.equal(fresh.decision.publicWeb, "search");
  assert.equal(fresh.decision.researchProfileId, "tavily");
  assert.equal(fresh.decision.argumentsHash?.length, 64);
  assert.equal(fresh.query, "What is the latest Electron release?");
});

test("explicit web language authorizes a search even when preference is off", () => {
  for (const prompt of [
    "Look this up for me",
    "Find current information about the latest release",
  ]) {
    const plan = prepareEvidencePlan({
      configuredResearchProfiles: configured,
      intent: "auto",
      preference: "off",
      prompt,
    });
    assert.equal(plan.decision.publicWeb, "search");
    assert.equal(plan.decision.reasonCode, "explicit_web_search");
  }
});

test("competitor comparisons automatically request public evidence", () => {
  const comparison = prepareEvidencePlan({
    configuredResearchProfiles: ["openrouter"],
    intent: "auto",
    preference: "automatic",
    prompt: "Review FieldRadar and compare it against its competitors",
  });
  assert.equal(comparison.decision.publicWeb, "search");
  assert.equal(comparison.decision.researchProfileId, "openrouter");
  assert.equal(
    comparison.query,
    "Review FieldRadar and compare it against its competitors",
  );
});

test("repository reviews use public evidence only for an explicit comparison", () => {
  assert.equal(requestsPublicComparison("review repo"), false);
  assert.equal(requestsPublicComparison("deep review Teyrin"), false);
  assert.equal(
    requestsPublicComparison("Review Teyrin and compare it with competitors"),
    true,
  );
  for (const denied of [
    "Review Teyrin, but do not compare it with competitors or search the web",
    "Review Teyrin without competitor comparison",
    "Review Teyrin with no public market research",
  ]) {
    assert.equal(requestsPublicComparison(denied), false, denied);
  }
});

test("ordinary repository reviews suppress search before consent or dispatch", () => {
  const automatic = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "auto",
    preference: "automatic",
    prompt: "review repo",
  });
  const scoped = suppressWebForRepositoryReview(automatic, "review repo");
  assert.equal(scoped.decision.publicWeb, "none");
  assert.equal(scoped.decision.reasonCode, "repository_review_only");
  assert.equal(scoped.decision.argumentsHash, undefined);
  assert.equal(scoped.decision.researchProfileId, undefined);
  assert.equal(scoped.query, undefined);

  const comparison = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "auto",
    preference: "automatic",
    prompt: "review Teyrin and compare it with competitors",
  });
  assert.equal(
    suppressWebForRepositoryReview(
      comparison,
      "review Teyrin and compare it with competitors",
    ).decision.publicWeb,
    "search",
  );

  const deniedPrompt =
    "Review Teyrin, but do not compare it with competitors or search the web";
  const denied = suppressWebForRepositoryReview(
    prepareEvidencePlan({
      configuredResearchProfiles: configured,
      intent: "auto",
      preference: "automatic",
      prompt: deniedPrompt,
    }),
    deniedPrompt,
  );
  assert.equal(denied.decision.publicWeb, "none");
  assert.equal(denied.decision.reasonCode, "repository_review_only");
  assert.equal(denied.query, undefined);
});

test("Web Off does not treat a competitor comparison as browsing consent", () => {
  const comparison = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "auto",
    preference: "off",
    prompt: "Compare Node.js against competing server-side runtimes.",
  });
  assert.equal(comparison.decision.publicWeb, "none");
  assert.equal(comparison.decision.reasonCode, "preference_off");
  assert.equal(comparison.query, undefined);
});
test("Work intent permits public web when the query itself is safe", () => {
  const work = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "work",
    preference: "automatic",
    prompt: "Compare the current fixture guidance with my work evidence.",
  });
  assert.equal(work.decision.publicWeb, "search");
  assert.equal(work.decision.workspace, "approved");
  assert.equal(work.decision.queryClassification, "internal");
  assert.equal(work.decision.limits.maxRequests, 4);
});

test("ask is one-time consent and off performs no automatic search", () => {
  const asking = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "auto",
    preference: "ask",
    prompt: "What is the weather today?",
  });
  assert.equal(asking.decision.publicWeb, "ask");
  assert.equal(
    approvePreparedEvidencePlan(asking).decision.publicWeb,
    "search",
  );
  assert.equal(declinePreparedEvidencePlan(asking).decision.publicWeb, "none");
  assert.equal(
    prepareEvidencePlan({
      configuredResearchProfiles: configured,
      intent: "auto",
      preference: "off",
      prompt: "What is the weather today?",
    }).decision.publicWeb,
    "none",
  );
});

test("sensitive prompts and unconfigured research fail closed", () => {
  const sensitive = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "auto",
    preference: "automatic",
    prompt: "Search online for password=super-secret",
  });
  assert.equal(sensitive.decision.publicWeb, "none");
  assert.equal(sensitive.decision.reasonCode, "confidential_query_denied");
  assert.equal(sensitive.query, undefined);
  const unconfigured = prepareEvidencePlan({
    configuredResearchProfiles: [],
    intent: "auto",
    preference: "automatic",
    prompt: "What is the news today?",
  });
  assert.equal(unconfigured.decision.reasonCode, "research_not_configured");
});

test("manual confidential and restricted classifications disable web before planning", () => {
  for (const classification of ["confidential", "restricted"] as const) {
    const plan = prepareEvidencePlan({
      classification,
      configuredResearchProfiles: configured,
      intent: "research",
      preference: "automatic",
      prompt: "Find the latest public guidance",
    });
    assert.equal(plan.decision.publicWeb, "none");
    assert.equal(plan.decision.queryClassification, classification);
    assert.equal(plan.query, undefined);
  }
});

test("classification suppression also fails closed for an already prepared plan", () => {
  const prepared = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "auto",
    preference: "automatic",
    prompt: "What is the latest release?",
  });
  const suppressed = suppressWebForClassification(prepared, "restricted");
  assert.equal(suppressed.decision.publicWeb, "none");
  assert.equal(suppressed.decision.reasonCode, "confidential_query_denied");
  assert.equal(suppressed.query, undefined);
});
test("renderer-selected provider is ignored for automatic planning", () => {
  const plan = prepareEvidencePlan({
    configuredResearchProfiles: configured,
    intent: "auto",
    preference: "automatic",
    prompt: "What is the latest release?",
    requestedResearchProfile: "firecrawl",
  });
  assert.equal(plan.decision.researchProfileId, "tavily");
  assert.equal(plan.decision.limits.maxRequests, 4);
});

test("everyday live questions like Leeds weather resolve to automatic search with built-in DuckDuckGo", () => {
  const plan = prepareEvidencePlan({
    configuredResearchProfiles: ["duckduckgo"],
    intent: "auto",
    preference: "automatic",
    prompt: "whats the weather like in leeds today",
  });
  assert.equal(plan.decision.publicWeb, "search");
  assert.equal(plan.decision.researchProfileId, "duckduckgo");
  assert.equal(plan.decision.reasonCode, "automatic_web_available");
  assert.equal(plan.query, "whats the weather like in leeds today");
});
