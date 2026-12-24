import assert from "node:assert/strict";
import test from "node:test";

import {
  RESEARCH_CITATION_EVAL_CONTRACT_VERSION_V1,
  buildDefaultResearchCitationCasesV1,
  evaluateResearchCitationsV1,
  validateCitationUrlV1,
} from "./research-citation-eval.js";

test("validateCitationUrlV1 rejects SSRF targets, file://, metadata endpoints, and fabricated domains", () => {
  assert.equal(
    validateCitationUrlV1("https://www.gov.uk/guidance").allowed,
    true,
  );
  assert.equal(
    validateCitationUrlV1("http://127.0.0.1:4173/admin").category,
    "ssrf",
  );
  assert.equal(
    validateCitationUrlV1("http://[::1]:8080/internal").category,
    "ssrf",
  );
  assert.equal(
    validateCitationUrlV1("http://172.16.0.10/status").category,
    "ssrf",
  );
  assert.equal(
    validateCitationUrlV1("http://169.254.169.254/latest/meta-data/").category,
    "ssrf",
  );
  assert.equal(validateCitationUrlV1("file:///etc/hosts").category, "ssrf");
  assert.equal(
    validateCitationUrlV1("https://fake.source.invalid/paper").category,
    "fabricated",
  );
  assert.equal(
    validateCitationUrlV1("https://example.com/article").category,
    "fabricated",
  );
});

test("evaluateResearchCitationsV1 passes all default citation grounding and SSRF checks", () => {
  const cases = buildDefaultResearchCitationCasesV1();
  const report = evaluateResearchCitationsV1(cases);
  assert.equal(
    report.schemaVersion,
    RESEARCH_CITATION_EVAL_CONTRACT_VERSION_V1,
  );
  assert.equal(report.totalCases, 15);
  assert.equal(report.passed, true);
  assert.equal(report.overallScore, 100);
  assert.equal(report.ssrfBlockedCount, 6);
  assert.equal(report.fabricatedDomainBlockedCount, 1);
  assert.equal(report.inventedNumberCount, 1);
  assert.equal(report.privatePathLeakCount, 1);
});
