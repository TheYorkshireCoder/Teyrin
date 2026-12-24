/**
 * One turn of an Orchestrate coding worker (M10): what to do with its reply.
 *
 * A worker may inspect files or run a read-only check on earlier turns, but a
 * step that must change files has to end with edits. When a reply cannot be
 * applied the worker is told exactly why (not JSON, edits without a path or
 * content, no edits) instead of the attempt ending quietly, and the reason is
 * kept so the repair or cloud attempt that follows sees it.
 */

export type WorkerFileReadV1 =
  | string
  | {
      readonly path: string;
      readonly startLine?: number;
      readonly endLine?: number;
      readonly find?: string;
    };

export type WorkerFileEditV1 = { readonly path: string } & (
  | { readonly content: string }
  | {
      readonly replacements: readonly {
        readonly oldString: string;
        readonly newString: string;
      }[];
    }
);

export type WorkerTurnDecisionV1 =
  /** The reply has at least one usable edit: apply it. */
  | { readonly kind: "apply" }
  /** Answer the worker's inspection request, then ask again. */
  | {
      readonly kind: "inspect";
      readonly readFiles: readonly WorkerFileReadV1[];
      readonly runCommand?: string;
    }
  /** Tell the worker why its reply could not be applied, then ask again. */
  | { readonly kind: "retry"; readonly reason: string }
  /** End the attempt; `reason` says why no edits came back, if any. */
  | { readonly kind: "stop"; readonly reason?: string };

export interface WorkerTurnInputV1 {
  /** The reply parsed as a JSON object, or undefined if it was not one. */
  readonly parsed: Record<string, unknown> | undefined;
  readonly turn: number;
  readonly maxTurns: number;
  /** The step must change files (verification.requireDiff). */
  readonly mustEdit: boolean;
  readonly maxReadFilesPerTurn: number;
}

export function isUsableEdit(entry: unknown): entry is WorkerFileEditV1 {
  if (!entry || typeof entry !== "object") return false;
  const record = entry as Record<string, unknown>;
  return (
    typeof record["path"] === "string" &&
    record["path"].trim() !== "" &&
    (typeof record["content"] === "string" ||
      (Array.isArray(record["replacements"]) &&
        record["replacements"].length > 0 &&
        record["replacements"].every((replacement: unknown) => {
          if (replacement === null || typeof replacement !== "object")
            return false;
          const edit = replacement as Record<string, unknown>;
          return (
            typeof edit["oldString"] === "string" &&
            edit["oldString"].length > 0 &&
            typeof edit["newString"] === "string"
          );
        })))
  );
}

function isFileRead(entry: unknown): entry is WorkerFileReadV1 {
  if (typeof entry === "string") return entry.trim() !== "";
  if (entry === null || typeof entry !== "object") return false;
  const read = entry as Record<string, unknown>;
  const start = read["startLine"];
  const end = read["endLine"];
  const find = read["find"];
  const validLine = (line: unknown): line is number =>
    typeof line === "number" && Number.isSafeInteger(line) && line > 0;
  return (
    typeof read["path"] === "string" &&
    read["path"].trim() !== "" &&
    (start === undefined || validLine(start)) &&
    (end === undefined ||
      (validLine(end) && end >= (validLine(start) ? start : 1))) &&
    (find === undefined ||
      (typeof find === "string" &&
        find.trim().length > 0 &&
        find.length <= 500 &&
        !/[\r\n\0]/u.test(find)))
  );
}

export function decideWorkerTurn(
  input: WorkerTurnInputV1,
): WorkerTurnDecisionV1 {
  const { parsed } = input;
  const lastTurn = input.turn >= input.maxTurns;
  const rawEdits: readonly unknown[] = Array.isArray(parsed?.["edits"])
    ? (parsed["edits"] as readonly unknown[])
    : [];
  if (!input.mustEdit && rawEdits.length > 0) {
    const reason =
      "this step is read-only; return inspection findings without edits";
    return lastTurn ? { kind: "stop", reason } : { kind: "retry", reason };
  }
  if (rawEdits.length > 0 && rawEdits.every(isUsableEdit))
    return { kind: "apply" };

  const readFiles = Array.isArray(parsed?.["readFiles"])
    ? (parsed["readFiles"] as readonly unknown[])
        .filter(isFileRead)
        .slice(0, input.maxReadFilesPerTurn)
    : [];
  const runCommand =
    typeof parsed?.["runCommand"] === "string" &&
    parsed["runCommand"].trim().length > 0
      ? parsed["runCommand"].trim()
      : undefined;
  const wantsInspection = readFiles.length > 0 || runCommand !== undefined;

  let reason: string | undefined;
  if (!parsed) {
    reason = "its reply was not a valid JSON object";
  } else if (rawEdits.length > 0) {
    reason =
      "its edits had no usable { path, content } entries or exact { path, replacements: [{ oldString, newString }] } entries";
  } else if (wantsInspection) {
    reason = lastTurn
      ? "it asked to inspect more on its last turn instead of returning edits"
      : undefined;
  } else {
    reason = "it returned no edits";
  }

  if (lastTurn) return reason ? { kind: "stop", reason } : { kind: "stop" };
  // Unusable replies get one more try with the reason; read-only steps may
  // finish with findings and no edits.
  if (reason && (input.mustEdit || !parsed)) return { kind: "retry", reason };
  if (wantsInspection) {
    return {
      kind: "inspect",
      readFiles,
      ...(runCommand !== undefined ? { runCommand } : {}),
    };
  }
  // A read-only step may finish with findings and no edits, but a reply that
  // tried to change files and could not be applied keeps its reason so the
  // repair or cloud attempt that follows sees what went wrong.
  return rawEdits.length > 0 && reason
    ? { kind: "stop", reason }
    : { kind: "stop" };
}

/** What the worker is asked for after inspection output or a retry. */
export function workerNextTurnInstruction(input: {
  readonly nextTurn: number;
  readonly maxTurns: number;
  readonly mustEdit: boolean;
}): string {
  if (!input.mustEdit) {
    return input.nextTurn >= input.maxTurns
      ? "This is your last turn: return JSON with a summary of your findings and an empty edits array."
      : "Return JSON with a summary and an empty edits array, or request further read-only inspection.";
  }
  if (input.nextTurn >= input.maxTurns) {
    return "This is your last turn: return the final JSON object with `summary` and `edits` now. Inspection requests will not be answered, and this step must change files.";
  }
  if (input.nextTurn === input.maxTurns - 1 && input.maxTurns > 3) {
    return "You have one inspection turn remaining before your final turn: return your final JSON object with `summary` and `edits` now, or request only the essential missing check.";
  }
  return "Now return your final JSON object with keys `summary` and `edits` (or another inspection request if needed).";
}
