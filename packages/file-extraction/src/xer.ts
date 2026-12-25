/*
 * Primavera P6's exchange format: tables of tab-separated text. Written in
 * the alphabet of the computer that made it, which the file doesn't name.
 */
import type { ExtractionResult } from "./types.js";

export function decodeXer(bytes: Uint8Array): string {
  if (!Buffer.from(bytes.subarray(0, 16)).toString("latin1").includes("ERMHDR"))
    throw new TypeError("This file does not look like a Primavera .xer file.");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // An older export, in a Windows alphabet.
  }
  // Accents stand alone among plain letters. Whole words of high bytes are
  // Cyrillic when most are its small letters, or else Chinese in pairs.
  let high = 0;
  let small = 0;
  let together = 0;
  bytes.forEach((byte, index) => {
    if (byte < 128) return;
    high += 1;
    if (byte >= 0xe0) small += 1;
    if ((bytes[index - 1] ?? 0) >= 128) together += 1;
  });
  if (together < high * 0.4)
    return new TextDecoder("windows-1252").decode(bytes);
  if (small > high * 0.55) return new TextDecoder("windows-1251").decode(bytes);
  try {
    return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** The tables and columns worth reading out of the hundred or so in a file. */
const SHOWN: Readonly<Record<string, readonly [string, readonly string[]]>> = {
  PROJECT: [
    "Projects",
    "proj_id proj_short_name plan_start_date plan_end_date scd_end_date last_recalc_date".split(
      " ",
    ),
  ],
  PROJWBS: [
    "Work breakdown",
    "wbs_id parent_wbs_id wbs_short_name wbs_name".split(" "),
  ],
  RSRC: ["Resources", "rsrc_id rsrc_short_name rsrc_name rsrc_type".split(" ")],
  TASK: [
    "Activities",
    "task_id wbs_id task_code task_name task_type status_code phys_complete_pct target_drtn_hr_cnt remain_drtn_hr_cnt total_float_hr_cnt early_start_date early_end_date act_start_date act_end_date target_start_date target_end_date cstr_type cstr_date".split(
      " ",
    ),
  ],
  TASKPRED: ["Links", "task_id pred_task_id pred_type lag_hr_cnt".split(" ")],
};

export function extractXer(bytes: Uint8Array): ExtractionResult {
  const found = new Map<string, string[]>();
  let columns: number[] = [];
  let lines: string[] | undefined;
  let name = "";
  for (const line of decodeXer(bytes).split(/\r?\n/u)) {
    const [kind, ...cells] = line.split("\t");
    if (kind === "%T") {
      name = cells[0]?.trim() ?? "";
      lines = undefined;
    } else if (kind === "%F" && SHOWN[name]) {
      columns = SHOWN[name][1].map((one) => cells.indexOf(one));
      const kept = columns.filter((at) => at >= 0);
      columns = kept;
      lines = [kept.map((at) => cells[at]).join(" | ")];
      found.set(name, lines);
    } else if (kind === "%R" && lines)
      lines.push(columns.map((at) => cells[at] ?? "").join(" | "));
  }
  const activities = Math.max(0, (found.get("TASK")?.length ?? 0) - 1);
  const units = Object.entries(SHOWN).flatMap(([table, [label]]) => {
    const rows = found.get(table);
    return rows && rows.length > 1 ? [{ label, text: rows.join("\n") }] : [];
  });
  return {
    status: units.length ? "extracted" : "unsupported",
    summary: `Primavera P6 programme, ${activities} activit${activities === 1 ? "y" : "ies"}`,
    units: units.map((unit, index) => ({
      ...unit,
      index: index + 1,
      kind: "section",
    })),
    warnings: [],
  };
}
