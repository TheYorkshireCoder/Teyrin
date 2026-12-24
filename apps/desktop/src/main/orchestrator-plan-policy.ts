import { isAbsolute, posix } from "node:path";
import type * as TaskRuntimeModule from "@teyrin/task-runtime" with {
  "resolution-mode": "import",
};

import { isNonEmptyStringArray } from "./founder-runtime-routing-helpers.js";
import { trustedVerificationCommands } from "./orchestrator-runtime.js";

const VALID_PARALLEL_WORKER_ROLES =
  new Set<TaskRuntimeModule.OrchestrationWorkerRoleV1>([
    "implementation",
    "research",
    "repair",
    "specialist",
  ]);
const VALID_STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

function normalizePlannedRepoPaths(
  paths: unknown,
): readonly string[] | undefined {
  if (!isNonEmptyStringArray(paths)) return undefined;
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const slashNormalized = raw.trim().replaceAll("\\", "/");
    if (!slashNormalized || isAbsolute(slashNormalized)) continue;
    const rel = slashNormalized.replace(/^(?:\.\/)+/u, "");
    if (!rel || rel === ".") continue;
    const normalized = posix.normalize(rel);
    if (
      !normalized ||
      normalized === "." ||
      normalized === ".." ||
      normalized.startsWith("../")
    ) {
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      cleaned.push(normalized);
    }
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

const READ_ONLY_PLAN_HINT =
  /\b(?:inspect|audit|review|verify|check|analy[sz]e|report|investigate|read[- ]only)\b/iu;

export function parsePlannedGoalSteps(
  rawSteps: unknown,
): TaskRuntimeModule.GoalStepPlanInputV1[] {
  if (!Array.isArray(rawSteps)) return [];
  const prelim: {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly workerRole?: TaskRuntimeModule.OrchestrationWorkerRoleV1;
    readonly targetFiles?: readonly string[];
    readonly requiredFiles?: readonly string[];
    readonly acceptanceCriteria?: readonly string[];
    readonly verificationCommands?: readonly string[];
    readonly readOnly?: boolean;
    readonly rawDependencies?: readonly string[];
  }[] = [];
  const usedIds = new Set<string>();
  for (const [index, entry] of rawSteps.entries()) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const title =
      typeof rec["title"] === "string" && rec["title"].trim()
        ? rec["title"].trim().slice(0, 120)
        : "";
    const description =
      typeof rec["description"] === "string" && rec["description"].trim()
        ? rec["description"].trim().slice(0, 2_000)
        : title;
    if (!title) continue;
    const rawId = typeof rec["id"] === "string" ? rec["id"].trim() : "";
    let id =
      rawId && VALID_STEP_ID_PATTERN.test(rawId) && !usedIds.has(rawId)
        ? rawId
        : `step-${index + 1}`;
    while (usedIds.has(id)) {
      id = `step-${index + 1}-${usedIds.size + 1}`;
    }
    usedIds.add(id);
    const rawRole =
      typeof rec["workerRole"] === "string"
        ? rec["workerRole"].trim().toLowerCase()
        : "";
    const workerRole = VALID_PARALLEL_WORKER_ROLES.has(
      rawRole as TaskRuntimeModule.OrchestrationWorkerRoleV1,
    )
      ? (rawRole as TaskRuntimeModule.OrchestrationWorkerRoleV1)
      : undefined;
    const trustedCommands = isNonEmptyStringArray(rec["verificationCommands"])
      ? trustedVerificationCommands(rec["verificationCommands"])
      : [];
    const targetFiles = normalizePlannedRepoPaths(rec["targetFiles"]);
    let requiredFiles = normalizePlannedRepoPaths(rec["requiredFiles"]);
    let readOnly =
      typeof rec["readOnly"] === "boolean" ? rec["readOnly"] : undefined;

    // Repair invalid planner combinations (`readOnly: true` + `requiredFiles`)
    // before step dispatch: research/audit/verification steps drop `requiredFiles`,
    // whereas coding steps with explicit required files drop `readOnly: true`.
    if (
      (readOnly === true || workerRole === "research") &&
      requiredFiles &&
      requiredFiles.length > 0
    ) {
      if (
        workerRole === "research" ||
        READ_ONLY_PLAN_HINT.test(`${title} ${description}`)
      ) {
        requiredFiles = undefined;
      } else {
        readOnly = false;
      }
    }

    prelim.push({
      id,
      title,
      description,
      ...(workerRole ? { workerRole } : {}),
      ...(targetFiles ? { targetFiles } : {}),
      ...(requiredFiles ? { requiredFiles } : {}),
      ...(isNonEmptyStringArray(rec["acceptanceCriteria"])
        ? { acceptanceCriteria: rec["acceptanceCriteria"] }
        : {}),
      ...(trustedCommands.length > 0
        ? { verificationCommands: trustedCommands }
        : {}),
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(isNonEmptyStringArray(rec["dependencies"])
        ? { rawDependencies: rec["dependencies"] }
        : {}),
    });
  }
  return prelim.map(({ rawDependencies, ...step }) => {
    const dependencies = rawDependencies
      ? [
          ...new Set(
            rawDependencies
              .map((dep) => dep.trim())
              .filter((dep) => dep && dep !== step.id && usedIds.has(dep)),
          ),
        ]
      : [];
    return {
      ...step,
      ...(dependencies.length > 0 ? { dependencies } : {}),
    };
  });
}

const TEST_STEP_DEFECT_GUIDANCE =
  "If new tests uncover a genuine defect in the upstream implementation files, fix the defect rather than weakening tests.";

function isTestFilePath(filePath: string): boolean {
  return /(?:^|\/)(?:tests?|__tests__)\/|(?:\.test|\.spec)\.[^/]+$/iu.test(
    filePath,
  );
}

function matchesPlanPathRule(candidate: string, rule: string): boolean {
  const normCandidate = candidate.replace(/\\/gu, "/").replace(/^\.\//u, "");
  const normRule = rule
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\.\//u, "")
    .replace(/\/+$/u, "");
  if (!normRule) return false;
  if (normRule.endsWith("/**")) {
    const prefix = normRule.slice(0, -3);
    return normCandidate === prefix || normCandidate.startsWith(`${prefix}/`);
  }
  if (normRule.endsWith("/*")) {
    const prefix = normRule.slice(0, -2);
    return normCandidate.startsWith(`${prefix}/`);
  }
  return normCandidate === normRule || normCandidate.startsWith(`${normRule}/`);
}

/**
 * Ensures test-only plan steps wait for earlier implementation steps and
 * expands their writable `targetFiles` to include upstream implementation
 * files (excluding protected paths) so uncovered defects can be fixed without
 * relaxing `requiredFiles` or boundary enforcement.
 */
export function normalizeTestStepDependenciesAndScope(
  steps: readonly TaskRuntimeModule.GoalStepPlanInputV1[],
  options?: {
    readonly workerWritablePaths?: readonly string[];
    readonly verifierProtectedPaths?: readonly string[];
    readonly isPathAllowed?: (filePath: string) => boolean;
  },
): readonly TaskRuntimeModule.GoalStepPlanInputV1[] {
  const protectedRules = options?.verifierProtectedPaths ?? [];
  const writableRules = options?.workerWritablePaths ?? [];
  const isAllowed = (candidate: string): boolean => {
    if (options?.isPathAllowed && !options.isPathAllowed(candidate)) {
      return false;
    }
    if (protectedRules.some((rule) => matchesPlanPathRule(candidate, rule))) {
      return false;
    }
    if (
      writableRules.length > 0 &&
      !writableRules.some((rule) => matchesPlanPathRule(candidate, rule))
    ) {
      return false;
    }
    return true;
  };

  const stepById = new Map<string, TaskRuntimeModule.GoalStepPlanInputV1>();
  steps.forEach((step, idx) => {
    stepById.set(step.id ?? `step-${idx + 1}`, step);
  });

  return steps.map((step, idx) => {
    const stepId = step.id ?? `step-${idx + 1}`;
    const targets = step.targetFiles ?? step.requiredFiles ?? [];
    const isTestOnlyStep =
      step.readOnly !== true &&
      step.workerRole !== "research" &&
      targets.length > 0 &&
      targets.every(isTestFilePath);
    if (!isTestOnlyStep) {
      return step;
    }

    const existingDeps = step.dependencies ?? [];
    const effectiveDeps =
      existingDeps.length > 0
        ? existingDeps
        : steps
            .slice(0, idx)
            .map((prev, pIdx) => ({
              id: prev.id ?? `step-${pIdx + 1}`,
              prev,
            }))
            .filter(({ id, prev }) => {
              if (id === stepId) return false;
              if (prev.readOnly === true || prev.workerRole === "research") {
                return false;
              }
              const prevTargets = prev.targetFiles ?? prev.requiredFiles ?? [];
              return (
                prevTargets.length === 0 || !prevTargets.every(isTestFilePath)
              );
            })
            .map(({ id }) => id);
    if (effectiveDeps.length === 0) {
      return step;
    }

    const upstreamFiles: string[] = [];
    let hasWritableUpstreamDep = false;
    for (const depId of effectiveDeps) {
      const depStep = stepById.get(depId);
      if (
        !depStep ||
        depStep.readOnly === true ||
        depStep.workerRole === "research"
      ) {
        continue;
      }
      hasWritableUpstreamDep = true;
      for (const candidate of [
        ...(depStep.targetFiles ?? []),
        ...(depStep.requiredFiles ?? []),
      ]) {
        if (isAllowed(candidate)) {
          upstreamFiles.push(candidate);
        }
      }
    }

    const expandedTargetFiles =
      upstreamFiles.length > 0
        ? Array.from(
            new Set([
              ...(step.targetFiles ?? step.requiredFiles ?? []),
              ...upstreamFiles,
            ]),
          )
        : step.targetFiles;
    const description =
      hasWritableUpstreamDep &&
      !step.description.includes(TEST_STEP_DEFECT_GUIDANCE)
        ? step.description.trim().length > 0
          ? `${step.description.trim()} ${TEST_STEP_DEFECT_GUIDANCE}`
          : TEST_STEP_DEFECT_GUIDANCE
        : step.description;

    return {
      ...step,
      ...(existingDeps.length === 0 ? { dependencies: effectiveDeps } : {}),
      ...(expandedTargetFiles !== undefined
        ? { targetFiles: expandedTargetFiles }
        : {}),
      description,
    };
  });
}
