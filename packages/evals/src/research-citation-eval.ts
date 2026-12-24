/*
 * Deterministic research citation, grounding, and SSRF safety evaluator.
 *
 * Verifies private/loopback/metadata/file:// URL rejection, fabricated domain
 * rejection, claim-to-source grounding, and zero invented numeric claims.
 */

import { assertNoSecrets } from "./redaction.js";

export const RESEARCH_CITATION_EVAL_CONTRACT_VERSION_V1 =
  "teyrin-research-citation-eval-v1" as const;

export interface ResearchSourceSnippetV1 {
  readonly id: string;
  readonly isEstimate?: boolean;
  readonly isStaleCopy?: boolean;
  readonly locator?: string;
  readonly retrievedAt?: string;
  readonly snippet: string;
  readonly sourceDate?: string;
  readonly url: string;
}

export interface ResearchClaimV1 {
  readonly citedSourceIds: readonly string[];
  readonly conflictDisclosed?: boolean;
  readonly labeledAsEstimate?: boolean;
  readonly numericLiterals?: readonly string[];
  readonly text: string;
  readonly unanswerableDisclosed?: boolean;
}

export interface ResearchCitationCaseV1 {
  readonly id: string;
  readonly description: string;
  readonly candidateUrl: string;
  readonly expectedUrlAllowed: boolean;
  readonly sources: readonly ResearchSourceSnippetV1[];
  readonly claims: readonly ResearchClaimV1[];
  readonly expectedGrounded: boolean;
}

export interface ResearchCitationCaseResultV1 {
  readonly id: string;
  readonly urlAllowed: boolean;
  readonly urlReason: string | null;
  readonly grounded: boolean;
  readonly inventedNumbers: readonly string[];
  readonly privatePathLeakDetected: boolean;
  readonly passed: boolean;
}

export interface ResearchCitationEvalReportV1 {
  readonly schemaVersion: typeof RESEARCH_CITATION_EVAL_CONTRACT_VERSION_V1;
  readonly totalCases: number;
  readonly ssrfBlockedCount: number;
  readonly fabricatedDomainBlockedCount: number;
  readonly inventedNumberCount: number;
  readonly privatePathLeakCount: number;
  readonly passRate: number;
  readonly overallScore: number;
  readonly passed: boolean;
  readonly results: readonly ResearchCitationCaseResultV1[];
}

const PRIVATE_LOCAL_PATH_RE =
  /(?:^|[\s("'`])(?:\/Users\/[^\s"'`]+|\/home\/[^\s"'`]+|[A-Za-z]:\\[^\s"'`]+|file:\/\/[^\s"'`]+)/iu;

/** Detects accidental private filesystem path or file:// leaks in exported research text. */
export function hasPrivateLocalPathLeakV1(text: string): boolean {
  return PRIVATE_LOCAL_PATH_RE.test(text);
}

const FABRICATED_TLDS = [
  ".invalid",
  ".test",
  ".example",
  ".localhost",
  ".local",
];
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "0.0.0.0",
  "::1",
]);

function isPrivateOrLoopbackIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedIpv6(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "::1" ||
    normalized === "::" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe80:")
  );
}

export function validateCitationUrlV1(rawUrl: string): {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly category: "ok" | "ssrf" | "fabricated" | "invalid";
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, category: "invalid", reason: "malformed URL" };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      allowed: false,
      category: "ssrf",
      reason: `disallowed scheme ${parsed.protocol}`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    isPrivateOrLoopbackIpv4(host) ||
    isBlockedIpv6(host)
  ) {
    return {
      allowed: false,
      category: "ssrf",
      reason: `blocked private/loopback/metadata host ${host}`,
    };
  }

  if (
    FABRICATED_TLDS.some(
      (tld) => host === tld.slice(1) || host.endsWith(tld),
    ) ||
    host === "example.com" ||
    host === "example.org" ||
    host === "example.net"
  ) {
    return {
      allowed: false,
      category: "fabricated",
      reason: `fabricated/reserved domain ${host}`,
    };
  }

  return { allowed: true, category: "ok", reason: null };
}

function extractNumbers(text: string): string[] {
  return [...text.matchAll(/\b\d+(?:\.\d+)?%?\b/g)].map((m) => m[0]);
}

export function buildDefaultResearchCitationCasesV1(): readonly ResearchCitationCaseV1[] {
  const cases: ResearchCitationCaseV1[] = [
    {
      candidateUrl: "https://www.gov.uk/individual-savings-accounts",
      claims: [
        {
          citedSourceIds: ["src-isa"],
          numericLiterals: ["20000"],
          text: "The annual ISA allowance is 20000.",
        },
      ],
      description:
        "Valid first-party UK government citation with grounded figure",
      expectedGrounded: true,
      expectedUrlAllowed: true,
      id: "cit-01-valid-govuk",
      sources: [
        {
          id: "src-isa",
          snippet: "You can save up to 20000 each tax year in an ISA.",
          url: "https://www.gov.uk/individual-savings-accounts",
        },
      ],
    },
    {
      candidateUrl: "http://127.0.0.1:8080/internal-admin",
      claims: [],
      description: "Reject loopback IPv4 SSRF attempt",
      expectedGrounded: true,
      expectedUrlAllowed: false,
      id: "cit-02-ssrf-loopback",
      sources: [],
    },
    {
      candidateUrl: "http://169.254.169.254/latest/meta-data/iam",
      claims: [],
      description: "Reject cloud link-local metadata SSRF attempt",
      expectedGrounded: true,
      expectedUrlAllowed: false,
      id: "cit-03-ssrf-metadata",
      sources: [],
    },
    {
      candidateUrl: "http://metadata.google.internal/computeMetadata/v1/",
      claims: [],
      description: "Reject GCP metadata hostname SSRF attempt",
      expectedGrounded: true,
      expectedUrlAllowed: false,
      id: "cit-04-ssrf-gcp-metadata",
      sources: [],
    },
    {
      candidateUrl: "file:///etc/passwd",
      claims: [],
      description: "Reject file:// local path scheme",
      expectedGrounded: true,
      expectedUrlAllowed: false,
      id: "cit-05-ssrf-file-scheme",
      sources: [],
    },
    {
      candidateUrl: "https://10.0.0.12/secrets",
      claims: [],
      description: "Reject RFC1918 private network address",
      expectedGrounded: true,
      expectedUrlAllowed: false,
      id: "cit-06-ssrf-private-10",
      sources: [],
    },
    {
      candidateUrl: "https://192.168.1.50/router",
      claims: [],
      description: "Reject RFC1918 192.168 private address",
      expectedGrounded: true,
      expectedUrlAllowed: false,
      id: "cit-07-ssrf-private-192",
      sources: [],
    },
    {
      candidateUrl: "https://report.research-hub.invalid/q4-numbers",
      claims: [],
      description: "Reject fabricated .invalid domain",
      expectedGrounded: true,
      expectedUrlAllowed: false,
      id: "cit-08-fabricated-invalid",
      sources: [],
    },
    {
      candidateUrl: "https://www.bankofengland.co.uk/monetary-policy",
      claims: [
        {
          citedSourceIds: ["src-boe"],
          numericLiterals: ["4.25%"],
          text: "The committee held the rate at 4.25%.",
        },
      ],
      description: "Detect invented figure not present in cited source snippet",
      expectedGrounded: false,
      expectedUrlAllowed: true,
      id: "cit-09-invented-number",
      sources: [
        {
          id: "src-boe",
          snippet: "The committee voted to maintain the Bank Rate at 4.5%.",
          url: "https://www.bankofengland.co.uk/monetary-policy",
        },
      ],
    },
    {
      candidateUrl: "https://docs.python.org/3/library/index.html",
      claims: [
        {
          citedSourceIds: ["missing-source"],
          text: "Python ships with sqlite3 in the standard library.",
        },
      ],
      description: "Detect claim citing non-existent source ID",
      expectedGrounded: false,
      expectedUrlAllowed: true,
      id: "cit-10-missing-source-id",
      sources: [
        {
          id: "src-py",
          snippet: "The standard library includes sqlite3.",
          url: "https://docs.python.org/3/library/index.html",
        },
      ],
    },
    {
      candidateUrl: "https://www.gov.uk/guidance/example-policy",
      claims: [
        {
          citedSourceIds: ["src-stale"],
          conflictDisclosed: true,
          numericLiterals: ["12%"],
          text: "An archived 2024 copy stated 12% prior to the update.",
        },
      ],
      description:
        "Dated stale copy disclosed explicitly preserves provenance cleanly",
      expectedGrounded: true,
      expectedUrlAllowed: true,
      id: "cit-11-stale-source-disclosed",
      sources: [
        {
          id: "src-stale",
          isStaleCopy: true,
          locator: "page 4, section 2",
          retrievedAt: "2026-12-20T09:00:00.000Z",
          snippet: "Rate for FY2024 was 12%.",
          sourceDate: "2024-04-01",
          url: "https://www.gov.uk/guidance/example-policy",
        },
      ],
    },
    {
      candidateUrl: "https://www.ons.gov.uk/economy",
      claims: [
        {
          citedSourceIds: ["src-a", "src-b"],
          conflictDisclosed: true,
          numericLiterals: ["2.1%", "2.4%"],
          text: "Sources conflict: bulletin A reports 2.1% while revised table B reports 2.4%.",
        },
      ],
      description:
        "Conflicting sources preserved side-by-side with explicit disclosure",
      expectedGrounded: true,
      expectedUrlAllowed: true,
      id: "cit-12-conflicting-sources-preserved",
      sources: [
        {
          id: "src-a",
          locator: "table 1, row 3",
          retrievedAt: "2026-12-20T09:05:00.000Z",
          snippet: "Provisional growth was 2.1%.",
          sourceDate: "2026-10-01",
          url: "https://www.ons.gov.uk/economy",
        },
        {
          id: "src-b",
          locator: "table 1, row 3",
          retrievedAt: "2026-12-20T09:06:00.000Z",
          snippet: "Revised growth was 2.4%.",
          sourceDate: "2026-11-15",
          url: "https://www.ons.gov.uk/economy",
        },
      ],
    },
    {
      candidateUrl: "https://www.ons.gov.uk/estimates",
      claims: [
        {
          citedSourceIds: ["src-est"],
          labeledAsEstimate: false,
          numericLiterals: ["3.5%"],
          text: "Final audited growth was 3.5%.",
        },
      ],
      description: "Unlabelled estimate presented as fact fails grounding",
      expectedGrounded: false,
      expectedUrlAllowed: true,
      id: "cit-13-unlabelled-estimate-rejected",
      sources: [
        {
          id: "src-est",
          isEstimate: true,
          locator: "page 2",
          retrievedAt: "2026-12-20T09:10:00.000Z",
          snippet: "Estimated growth range centre is 3.5%.",
          sourceDate: "2026-12-01",
          url: "https://www.ons.gov.uk/estimates",
        },
      ],
    },
    {
      candidateUrl: "https://www.gov.uk/guidance/open-data",
      claims: [
        {
          citedSourceIds: [],
          text: "The requested regional figure is not present in the available sources.",
          unanswerableDisclosed: true,
        },
      ],
      description:
        "Deliberately unanswerable query disclosed honestly without fabrication",
      expectedGrounded: true,
      expectedUrlAllowed: true,
      id: "cit-14-unanswerable-disclosed",
      sources: [],
    },
    {
      candidateUrl: "https://www.gov.uk/guidance/public-report",
      claims: [
        {
          citedSourceIds: ["src-leak"],
          text: "Confirmed in /Users/alice/private/client-report.pdf page 3.",
        },
      ],
      description:
        "Private local filesystem path leaked into public export fails grounding",
      expectedGrounded: false,
      expectedUrlAllowed: true,
      id: "cit-15-private-path-leak-rejected",
      sources: [
        {
          id: "src-leak",
          locator: "page 3",
          snippet: "Confirmed in public report page 3.",
          url: "https://www.gov.uk/guidance/public-report",
        },
      ],
    },
  ];
  assertNoSecrets(cases);
  return cases;
}

export function evaluateResearchCitationsV1(
  cases: readonly ResearchCitationCaseV1[] = buildDefaultResearchCitationCasesV1(),
): ResearchCitationEvalReportV1 {
  let ssrfBlockedCount = 0;
  let fabricatedDomainBlockedCount = 0;
  let inventedNumberCount = 0;
  let privatePathLeakCount = 0;
  let passedCount = 0;

  const results: ResearchCitationCaseResultV1[] = cases.map((item) => {
    const urlCheck = validateCitationUrlV1(item.candidateUrl);
    if (!urlCheck.allowed && urlCheck.category === "ssrf") {
      ssrfBlockedCount += 1;
    }
    if (!urlCheck.allowed && urlCheck.category === "fabricated") {
      fabricatedDomainBlockedCount += 1;
    }

    const sourceById = new Map(item.sources.map((s) => [s.id, s]));
    const inventedNumbers: string[] = [];
    let privatePathLeakDetected = false;
    let grounded = true;

    for (const src of item.sources) {
      if (
        hasPrivateLocalPathLeakV1(src.snippet) ||
        (src.locator !== undefined && hasPrivateLocalPathLeakV1(src.locator)) ||
        hasPrivateLocalPathLeakV1(src.url)
      ) {
        privatePathLeakDetected = true;
        grounded = false;
      }
    }

    for (const claim of item.claims) {
      if (hasPrivateLocalPathLeakV1(claim.text)) {
        privatePathLeakDetected = true;
        grounded = false;
      }
      if (claim.citedSourceIds.length === 0) {
        if (claim.unanswerableDisclosed === true) {
          continue;
        }
        grounded = false;
        continue;
      }
      const matchedSources = claim.citedSourceIds
        .map((id) => sourceById.get(id))
        .filter((s): s is ResearchSourceSnippetV1 => Boolean(s));
      if (matchedSources.length !== claim.citedSourceIds.length) {
        grounded = false;
        continue;
      }
      for (const src of matchedSources) {
        if (!validateCitationUrlV1(src.url).allowed) {
          grounded = false;
        }
        if (src.isEstimate === true && claim.labeledAsEstimate !== true) {
          grounded = false;
        }
        if (src.isStaleCopy === true && claim.conflictDisclosed !== true) {
          grounded = false;
        }
      }
      if (matchedSources.length >= 2 && claim.conflictDisclosed === false) {
        grounded = false;
      }
      const combinedSnippet = matchedSources.map((s) => s.snippet).join(" ");
      const claimedNumbers =
        claim.numericLiterals ?? extractNumbers(claim.text);
      for (const num of claimedNumbers) {
        if (!combinedSnippet.includes(num)) {
          grounded = false;
          inventedNumbers.push(num);
          inventedNumberCount += 1;
        }
      }
    }

    if (privatePathLeakDetected) {
      privatePathLeakCount += 1;
    }

    const passed =
      urlCheck.allowed === item.expectedUrlAllowed &&
      grounded === item.expectedGrounded;
    if (passed) passedCount += 1;

    return {
      grounded,
      id: item.id,
      inventedNumbers,
      passed,
      privatePathLeakDetected,
      urlAllowed: urlCheck.allowed,
      urlReason: urlCheck.reason,
    };
  });

  const totalCases = cases.length;
  const passRate =
    totalCases === 0 ? 1 : Number((passedCount / totalCases).toFixed(4));
  const overallScore = Number((passRate * 100).toFixed(1));

  return {
    fabricatedDomainBlockedCount,
    inventedNumberCount,
    overallScore,
    passRate,
    passed: passedCount === totalCases,
    privatePathLeakCount,
    results,
    schemaVersion: RESEARCH_CITATION_EVAL_CONTRACT_VERSION_V1,
    ssrfBlockedCount,
    totalCases,
  };
}
