#!/usr/bin/env node
/**
 * Deterministic offline summariser for sanitised rematch CSV/JSON attempt ledgers.
 * Strictly validates integrity, preserves unknown vs zero, excludes unstarted
 * placeholders from execution denominators, and keeps Auto separate from Pinned.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const UNSTARTED_STATUSES = new Set([
  "unstarted",
  "unstarted_402",
  "not_started",
]);

const BOOL_FIELDS = new Set([
  "ok",
  "hit_402",
  "has_commit",
  "working_tree_clean",
  "golden_untouched",
  "typecheck_pass",
  "lint_pass",
  "unit_pass",
  "build_pass",
  "e2e_pass",
  "all_five_pass",
  "false_completion_claim",
  "accepted_strict_harness",
  "accepted_audited_clean",
  "accepted_audited_with_notes",
]);

const NON_NEGATIVE_FIELDS = new Set([
  "model_changes",
  "elapsed_s",
  "first_edit_s",
  "last_edit_s",
  "post_edit_from_first_s",
  "post_edit_from_last_s",
  "first_full_verify_pass_s",
  "commit_at_s",
  "round_trips",
  "tool_calls_total",
  "tool_lookup",
  "tool_read",
  "tool_replace",
  "tool_edit",
  "tool_shell",
  "tool_grep_glob",
  "tool_browser",
  "duplicate_reads",
  "repeated_shell_calls",
  "shell_duration_s",
  "verification_overhead_s",
  "prompt_tokens",
  "cached_prompt_tokens",
  "uncached_prompt_tokens",
  "cache_hit_pct",
  "completion_tokens",
  "total_tokens",
  "cost_usd",
  "dirty_file_count",
  "weakened_assertions",
  "added_skips_or_only",
  "unit_passed_count",
  "e2e_passed_count",
  "e2e_failed_count",
  "external_gate_s",
  "hidden_passed",
  "hidden_total",
  "blind_score_20",
]);

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(cell);
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (inQuotes) {
    throw new Error("Malformed CSV: unterminated quoted field");
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  if (rows.length === 0) {
    throw new Error("Empty CSV input");
  }
  const header = rows[0].map((h) => h.trim());
  const out = [];
  for (let r = 1; r < rows.length; r += 1) {
    if (rows[r].length !== header.length) {
      throw new Error(
        `Malformed CSV row ${r + 1}: expected ${header.length} columns, got ${rows[r].length}`,
      );
    }
    const obj = {};
    for (let c = 0; c < header.length; c += 1) {
      obj[header[c]] = rows[r][c];
    }
    out.push(obj);
  }
  return out;
}

function parseStrictBoolean(value, field, attemptId, allowMissing) {
  if (typeof value === "boolean") return value;
  if (value === null || value === undefined) {
    if (allowMissing) return null;
    throw new Error(`Invalid boolean for ${field} in ${attemptId}: ${value}`);
  }
  const norm = String(value).trim().toLowerCase();
  if (norm === "true") return true;
  if (norm === "false") return false;
  if (
    allowMissing &&
    (norm === "" || norm === "unknown" || norm === "n/a" || norm === "none")
  ) {
    return null;
  }
  throw new Error(
    `Invalid boolean literal for ${field} in ${attemptId}: "${value}"`,
  );
}

function parseNonNegativeNumber(value, field, attemptId) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(
        `Invalid non-negative number for ${field} in ${attemptId}: ${value}`,
      );
    }
    return value;
  }
  const norm = String(value).trim().toLowerCase();
  if (norm === "" || norm === "unknown" || norm === "n/a" || norm === "none") {
    return null;
  }
  const num = Number(norm);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(
      `Invalid non-negative number for ${field} in ${attemptId}: "${value}"`,
    );
  }
  return num;
}

function canonicalModelSlug(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s || s === "unknown" || s === "n/a") return null;
  return s;
}

function normaliseAttempt(raw) {
  const attemptId = String(raw.attempt_id ?? raw.attemptId ?? "").trim();
  if (!attemptId) {
    throw new Error("Attempt row is missing attempt_id");
  }
  const status = String(raw.status ?? "")
    .trim()
    .toLowerCase();
  if (!status) {
    throw new Error(`Attempt ${attemptId} is missing status`);
  }
  const isUnstarted = UNSTARTED_STATUSES.has(status);
  const taskId = String(raw.task_id ?? raw.taskId ?? "").trim();
  const baselineSha = String(raw.baseline_sha ?? raw.baselineSha ?? "").trim();
  const arm = String(raw.arm ?? "").trim();
  const mode = String(raw.mode ?? "")
    .trim()
    .toLowerCase();
  const repRaw = parseNonNegativeNumber(raw.rep, "rep", attemptId);
  if (repRaw === null || !Number.isInteger(repRaw) || repRaw < 1) {
    throw new Error(`Invalid rep for ${attemptId}: ${raw.rep}`);
  }
  const out = {
    attempt_id: attemptId,
    rep: repRaw,
    task_id: taskId,
    baseline_sha: baselineSha,
    arm,
    engine: String(raw.engine ?? "").trim(),
    mode,
    configured_model: String(raw.configured_model ?? "").trim(),
    resolved_models: String(raw.resolved_models ?? "").trim(),
    status,
    isUnstarted,
    blind_letter: String(raw.blind_letter ?? "").trim(),
  };

  for (const f of BOOL_FIELDS) {
    if (f in raw) {
      out[f] = parseStrictBoolean(raw[f], f, attemptId, isUnstarted);
    } else {
      out[f] = null;
    }
  }
  for (const f of NON_NEGATIVE_FIELDS) {
    if (f in raw) {
      out[f] = parseNonNegativeNumber(raw[f], f, attemptId);
    } else {
      out[f] = null;
    }
  }
  return out;
}

export function validateAttempts(rawRows, options = {}) {
  const { allowMixedReps = false } = options;
  const seenIds = new Set();
  const baseByTask = new Map();
  const pinnedModels = new Set();
  const repsSeen = new Set();
  const attempts = [];

  for (const raw of rawRows) {
    const row = normaliseAttempt(raw);
    if (seenIds.has(row.attempt_id)) {
      throw new Error(`Duplicate attempt_id detected: ${row.attempt_id}`);
    }
    seenIds.add(row.attempt_id);

    if (row.task_id && row.baseline_sha) {
      const prevBase = baseByTask.get(row.task_id);
      if (prevBase && prevBase !== row.baseline_sha) {
        throw new Error(
          `Changed task base for ${row.task_id}: ${prevBase} vs ${row.baseline_sha}`,
        );
      }
      baseByTask.set(row.task_id, row.baseline_sha);
    }

    if (!row.isUnstarted) {
      repsSeen.add(row.rep);
      if (row.mode === "pinned") {
        const cfg = canonicalModelSlug(row.configured_model);
        if (cfg) pinnedModels.add(cfg);
        const resolved = canonicalModelSlug(row.resolved_models);
        if (cfg && resolved && !resolved.includes(";")) {
          if (resolved !== cfg) {
            throw new Error(
              `Mismatched pinned route in ${row.attempt_id}: configured=${row.configured_model}, resolved=${row.resolved_models}`,
            );
          }
        }
      }
    }
    attempts.push(row);
  }

  if (!allowMixedReps && repsSeen.size > 1) {
    throw new Error(
      `Mixed repetitions in single cohort: ${[...repsSeen].sort((a, b) => a - b).join(", ")}`,
    );
  }
  if (pinnedModels.size > 1) {
    throw new Error(
      `Mismatched pinned configured models across cohort: ${[...pinnedModels].join(", ")}`,
    );
  }
  return attempts;
}

function median(values) {
  const nums = values
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function sumKnown(values) {
  let total = 0;
  let knownCount = 0;
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      total += v;
      knownCount += 1;
    }
  }
  return { total: knownCount > 0 ? total : null, knownCount };
}

function divideOrNull(numerator, denominator) {
  if (numerator === null || !Number.isFinite(numerator) || denominator <= 0) {
    return null;
  }
  return numerator / denominator;
}

function roundTo(val, digits) {
  if (val === null || !Number.isFinite(val)) return null;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function summariseArmCohort(rows) {
  const totalElapsed = sumKnown(rows.map((r) => r.elapsed_s));
  const totalCost = sumKnown(rows.map((r) => r.cost_usd));
  const strictAccepted = rows.filter(
    (r) => r.accepted_strict_harness === true,
  ).length;
  const auditedCleanAccepted = rows.filter(
    (r) => r.accepted_audited_clean === true,
  ).length;
  const auditedScreenshotExceptionAccepted = rows.filter(
    (r) => r.accepted_audited_with_notes === true,
  ).length;
  const allFivePassCount = rows.filter((r) => r.all_five_pass === true).length;

  return {
    attempts: rows.length,
    allFivePassCount,
    strictAccepted,
    auditedCleanAccepted,
    auditedScreenshotExceptionAccepted,
    totalElapsedS: roundTo(totalElapsed.total, 1),
    knownElapsedCount: totalElapsed.knownCount,
    totalKnownCostUsd: roundTo(totalCost.total, 6),
    knownCostCount: totalCost.knownCount,
    unknownCostCount: rows.length - totalCost.knownCount,
    timePerStrictAcceptedS: roundTo(
      divideOrNull(totalElapsed.total, strictAccepted),
      1,
    ),
    costPerStrictAcceptedUsd: roundTo(
      divideOrNull(totalCost.total, strictAccepted),
      4,
    ),
    timePerAuditedCleanS: roundTo(
      divideOrNull(totalElapsed.total, auditedCleanAccepted),
      1,
    ),
    costPerAuditedCleanUsd: roundTo(
      divideOrNull(totalCost.total, auditedCleanAccepted),
      4,
    ),
    timePerAuditedScreenshotExceptionS: roundTo(
      divideOrNull(totalElapsed.total, auditedScreenshotExceptionAccepted),
      1,
    ),
    costPerAuditedScreenshotExceptionUsd: roundTo(
      divideOrNull(totalCost.total, auditedScreenshotExceptionAccepted),
      4,
    ),
  };
}

export function summariseRematch(rawRows, options = {}) {
  const attempts = validateAttempts(rawRows, options);
  const executed = attempts.filter((r) => !r.isUnstarted);
  const unstarted = attempts.filter((r) => r.isUnstarted);

  const pinned = executed.filter((r) => r.mode === "pinned");
  const auto = executed.filter((r) => r.mode === "auto");

  const teyrinPinned = pinned.filter((r) => r.arm === "teyrin-pinned");
  const opencode = pinned.filter((r) => r.arm === "opencode");

  const tasksWithBothPinned = new Set(
    teyrinPinned
      .filter((t) => opencode.some((o) => o.task_id === t.task_id))
      .map((t) => t.task_id),
  );
  const matchedNonBillingTasks = [...tasksWithBothPinned].filter((taskId) => {
    const t = teyrinPinned.find((r) => r.task_id === taskId);
    const o = opencode.find((r) => r.task_id === taskId);
    return t?.hit_402 !== true && o?.hit_402 !== true;
  });

  const matchedPassTasks = matchedNonBillingTasks.filter((taskId) => {
    const t = teyrinPinned.find((r) => r.task_id === taskId);
    const o = opencode.find((r) => r.task_id === taskId);
    return t?.all_five_pass === true && o?.all_five_pass === true;
  });

  const matchedTelemetryTasks = matchedPassTasks.filter((taskId) => {
    const t = teyrinPinned.find((r) => r.task_id === taskId);
    const o = opencode.find((r) => r.task_id === taskId);
    return (
      t?.first_edit_s !== null &&
      o?.first_edit_s !== null &&
      t?.round_trips !== null &&
      o?.round_trips !== null &&
      t?.tool_shell !== null &&
      o?.tool_shell !== null
    );
  });

  const buildActivityStats = (rows, passTasks, telTasks) => {
    const passRows = rows.filter((r) => passTasks.includes(r.task_id));
    const telRows = rows.filter((r) => telTasks.includes(r.task_id));
    return {
      passPairCount: passRows.length,
      medianWallTimeS: roundTo(median(passRows.map((r) => r.elapsed_s)), 1),
      medianCostUsd: roundTo(median(passRows.map((r) => r.cost_usd)), 6),
      medianCacheHitPct: roundTo(
        median(passRows.map((r) => r.cache_hit_pct)),
        2,
      ),
      totalUncachedInputTokens: sumKnown(
        passRows.map((r) => r.uncached_prompt_tokens),
      ).total,
      totalCompletionTokens: sumKnown(passRows.map((r) => r.completion_tokens))
        .total,
      telemetryPairCount: telRows.length,
      medianFirstEditS: roundTo(median(telRows.map((r) => r.first_edit_s)), 1),
      medianRoundTrips: roundTo(median(telRows.map((r) => r.round_trips)), 1),
      medianShellCalls: roundTo(median(telRows.map((r) => r.tool_shell)), 1),
    };
  };

  let blindTeyrinWins = 0;
  let blindOpencodeWins = 0;
  let blindTies = 0;
  for (const taskId of matchedNonBillingTasks) {
    const t = teyrinPinned.find((r) => r.task_id === taskId);
    const o = opencode.find((r) => r.task_id === taskId);
    if (t?.blind_score_20 === null || o?.blind_score_20 === null) continue;
    if (t.blind_score_20 > o.blind_score_20) blindTeyrinWins += 1;
    else if (o.blind_score_20 > t.blind_score_20) blindOpencodeWins += 1;
    else blindTies += 1;
  }

  return {
    counts: {
      totalRows: attempts.length,
      executedAttempts: executed.length,
      unstartedPlaceholders: unstarted.length,
      distinctExecutedTasks: new Set(executed.map((r) => r.task_id)).size,
      matchedNonBillingTaskCount: matchedNonBillingTasks.length,
      matchedPassTaskCount: matchedPassTasks.length,
      matchedTelemetryTaskCount: matchedTelemetryTasks.length,
    },
    pinnedAllStarted: {
      teyrinPinned: summariseArmCohort(teyrinPinned),
      opencode: summariseArmCohort(opencode),
    },
    pinnedMatchedNonBilling: {
      tasks: matchedNonBillingTasks,
      teyrinPinned: summariseArmCohort(
        teyrinPinned.filter((r) => matchedNonBillingTasks.includes(r.task_id)),
      ),
      opencode: summariseArmCohort(
        opencode.filter((r) => matchedNonBillingTasks.includes(r.task_id)),
      ),
      blindPreference: {
        teyrinWins: blindTeyrinWins,
        opencodeWins: blindOpencodeWins,
        ties: blindTies,
      },
    },
    pinnedActivity: {
      passTasks: matchedPassTasks,
      telemetryTasks: matchedTelemetryTasks,
      teyrinPinned: buildActivityStats(
        teyrinPinned,
        matchedPassTasks,
        matchedTelemetryTasks,
      ),
      opencode: buildActivityStats(
        opencode,
        matchedPassTasks,
        matchedTelemetryTasks,
      ),
    },
    autoSeparate: {
      ...summariseArmCohort(auto),
      tasks: auto.map((r) => ({
        attemptId: r.attempt_id,
        taskId: r.task_id,
        status: r.status,
        costUsd: r.cost_usd,
        allFivePass: r.all_five_pass,
      })),
    },
    unstartedIds: unstarted.map((r) => r.attempt_id),
  };
}

export function loadAttemptsFile(filePath) {
  const abs = path.resolve(filePath);
  const raw = fs.readFileSync(abs, "utf8");
  if (abs.toLowerCase().endsWith(".json")) {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.attempts)) return parsed.attempts;
    throw new Error("JSON input must be an array or { attempts: [...] }");
  }
  return parseCsv(raw);
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: node summarise-rematch.mjs <attempts.csv|json>");
    process.exit(1);
  }
  const summary = summariseRematch(loadAttemptsFile(target));
  console.log(JSON.stringify(summary, null, 2));
}
