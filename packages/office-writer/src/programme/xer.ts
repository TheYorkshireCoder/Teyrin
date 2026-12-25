import { currencyDecimals, currencyOf, currencySymbol } from "../locale.js";
import { DAY, isoDay, isoMoment } from "./calendar.js";
import { gangsNeeded, holidayMatters } from "./mspdi.js";
import type { ScheduledProgrammeV1, ScheduledTaskV1 } from "./schedule.js";

/*
 * Primavera P6's own exchange format (XER): tab-separated tables in the
 * Windows Latin-1 character set. Only planned work is written, no progress.
 */

type Row = Readonly<Record<string, number | string | undefined>>;

const CP1252 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

export function fitsWindowsLatin1(text: string): boolean {
  return [...text].every((character) => {
    const code = character.codePointAt(0)!;
    return (
      code < 128 || (code >= 160 && code <= 255) || CP1252.includes(character)
    );
  });
}

/** P6 reads XER as Windows Latin-1; anything it can't hold becomes "?". */
export function toWindowsLatin1(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const character of text) {
    const code = character.codePointAt(0)!;
    const special = CP1252.indexOf(character);
    if (code < 128 || (code >= 160 && code <= 255)) bytes.push(code);
    else if (special >= 0) bytes.push(128 + special);
    else {
      const plain = character.normalize("NFKD").replace(/\p{M}/gu, "");
      for (const part of plain || "?") {
        const value = part.charCodeAt(0);
        bytes.push(value < 128 ? value : 63);
      }
    }
  }
  return new Uint8Array(bytes);
}

function table(name: string, rows: readonly Row[]): readonly string[] {
  if (rows.length === 0) return [];
  const fields = Object.keys(rows[0]!);
  return [
    `%T\t${name}`,
    `%F\t${fields.join("\t")}`,
    ...rows.map(
      (row) =>
        `%R\t${fields.map((field) => String(row[field] ?? "").replace(/[\t\r\n]+/gu, " ")).join("\t")}`,
    ),
  ];
}

function moment(at: number): string {
  return isoMoment(at).slice(0, 16).replace("T", " ");
}

function clock(minutes: number): string {
  return isoMoment(minutes % DAY).slice(11, 16);
}

/** Days since 30 December 1899, as P6 dates a holiday. */
export const SERIAL_OFFSET = 25_569;

export function buildPrimaveraXer(
  programme: ScheduledProgrammeV1,
  options: { readonly created?: Date; readonly currency?: string } = {},
): Uint8Array {
  const { plan, tasks } = programme;
  const site = plan.calendars[0]!;
  const dayMinutes = site.periods.reduce(
    (sum, one) => sum + one.to - one.from,
    0,
  );
  const hours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;
  const currency =
    options.currency ?? currencyOf(programme.plan.country) ?? "USD";
  const created = options.created ?? new Date();
  const code =
    plan.title
      .toUpperCase()
      .replace(/[^A-Z0-9]+/gu, "-")
      .slice(0, 20)
      .replace(/^-|-$/gu, "") || "PROGRAMME";
  const id = new Map(tasks.map((one, index) => [one.task.id, index + 2]));
  const used = new Set([0, ...tasks.map((one) => one.task.calendar)]);
  const work = tasks.filter((one) => !one.group);
  const names = [...new Set(work.flatMap((one) => one.task.resources))];
  const parentWbs = (one: ScheduledTaskV1) =>
    one.task.parent === undefined ? 1 : id.get(one.task.parent)!;

  const periods = site.periods
    .map(
      (period, index) =>
        `(0||${index}(s|${clock(period.from)}|f|${clock(period.to)})())`,
    )
    .join("");
  const calendars = plan.calendars.flatMap((calendar, index) => {
    if (!used.has(index)) return [];
    const days = [0, 1, 2, 3, 4, 5, 6]
      .map(
        (day) =>
          `(0||${day + 1}()(${calendar.workingDays.includes(day) ? periods : ""}))`,
      )
      .join("");
    const closed = calendar.holidays
      .filter((one) => holidayMatters(programme, one))
      .flatMap((one) =>
        Array.from({ length: one.to - one.from + 1 }, (_, at) => one.from + at),
      )
      .map((day, at) => `(0||${at}(d|${day + SERIAL_OFFSET})())`)
      .join("");
    return [
      {
        clndr_id: index + 1,
        default_flag: "N",
        clndr_name: `${plan.title.slice(0, 100)} - ${calendar.name}`,
        proj_id: "",
        base_clndr_id: "",
        last_chng_date: "",
        clndr_type: "CA_Base",
        day_hr_cnt: hours(dayMinutes),
        week_hr_cnt: hours(dayMinutes * calendar.workingDays.length),
        month_hr_cnt: hours(dayMinutes * calendar.workingDays.length * 4),
        year_hr_cnt: hours(dayMinutes * calendar.workingDays.length * 48),
        clndr_data: `(0||CalendarData()((0||DaysOfWeek()(${days}))(0||Exceptions()(${closed}))))`,
      },
    ];
  });

  const constraints = (one: ScheduledTaskV1, starts: boolean): Row => {
    const { deadline } = one.task;
    const found: [string, string][] = [];
    if (one.pinned !== undefined)
      found.push([
        starts || one.minutes > 0 ? "CS_MSOA" : "CS_MEOA",
        moment(one.pinned),
      ]);
    if (deadline !== undefined)
      found.push([
        starts ? "CS_MSOB" : "CS_MEOB",
        moment(deadline * DAY + site.periods.at(-1)!.to),
      ]);
    return {
      cstr_type: found[0]?.[0],
      cstr_date: found[0]?.[1],
      cstr_type2: found[1]?.[0],
      cstr_date2: found[1]?.[1],
    };
  };
  const memos = work.filter((one) => one.task.notes);

  const lines = [
    [
      "ERMHDR",
      "18.8",
      isoDay(Math.floor(created.getTime() / 86_400_000)),
      "Project",
      "teyrin",
      "Teyrin",
      "dbxDatabaseNoName",
      "Project Management",
      currency,
    ].join("\t"),
    ...table("CURRTYPE", [
      {
        curr_id: 1,
        decimal_digit_cnt: currencyDecimals(currency),
        curr_symbol: currencySymbol(currency),
        decimal_symbol: ".",
        digit_group_symbol: ",",
        pos_curr_fmt_type: "#1.1",
        neg_curr_fmt_type: "(#1.1)",
        curr_type:
          new Intl.DisplayNames("en", { type: "currency" }).of(currency) ??
          currency,
        curr_short_name: currency,
        group_digit_cnt: 3,
        base_exch_rate: 1,
      },
    ]),
    ...table(
      "MEMOTYPE",
      memos.length > 0
        ? [
            {
              memo_type_id: 1,
              seq_num: 0,
              eps_flag: "N",
              proj_flag: "N",
              wbs_flag: "N",
              task_flag: "Y",
              memo_type: "Notes",
            },
          ]
        : [],
    ),
    ...table("PROJECT", [
      {
        proj_id: 1,
        fy_start_month_num: 1,
        rsrc_self_add_flag: "Y",
        allow_complete_flag: "Y",
        rsrc_multi_assign_flag: "Y",
        checkout_flag: "N",
        project_flag: "Y",
        step_complete_flag: "N",
        cost_qty_recalc_flag: "N",
        batch_sum_flag: "Y",
        name_sep_char: ".",
        def_complete_pct_type: "CP_Drtn",
        proj_short_name: code,
        clndr_id: 1,
        task_code_base: 1000,
        task_code_step: 10,
        priority_num: 10,
        wbs_max_sum_level: 0,
        strgy_priority_num: 100,
        critical_drtn_hr_cnt: 0,
        def_cost_per_qty: "0.0000",
        last_recalc_date: moment(programme.start),
        plan_start_date: moment(programme.start),
        scd_end_date: moment(programme.finish),
        add_date: moment(Math.floor(created.getTime() / 60_000)),
        def_duration_type: "DT_FixedDUR2",
        task_code_prefix: "A",
        def_qty_type: "QT_Hour",
        add_by_name: "teyrin",
        def_rate_type: "COST_PER_QTY",
        add_act_remain_flag: "N",
        act_this_per_link_flag: "Y",
        def_task_type: "TT_Task",
        act_pct_link_flag: "N",
        critical_path_type: "CT_TotFloat",
        task_code_prefix_flag: "Y",
        def_rollup_dates_flag: "Y",
        rem_target_link_flag: "Y",
        reset_planned_flag: "N",
        allow_neg_act_flag: "N",
        sum_assign_level: "SL_Taskrsrc",
        export_flag: "Y",
      },
    ]),
    ...table("CALENDAR", calendars),
    ...table("SCHEDOPTIONS", [
      {
        schedoptions_id: 1,
        proj_id: 1,
        sched_outer_depend_type: "SD_Both",
        sched_open_critical_flag: "N",
        sched_lag_early_start_flag: "Y",
        sched_retained_logic: "Y",
        sched_setplantoforecast: "N",
        sched_float_type: "FT_Min",
        sched_calendar_on_relationship_lag: "rcal_Successor",
        sched_use_expect_end_flag: "Y",
        sched_progress_override: "N",
      },
    ]),
    ...table("PROJWBS", [
      {
        wbs_id: 1,
        proj_id: 1,
        obs_id: "",
        seq_num: 0,
        est_wt: 1,
        proj_node_flag: "Y",
        sum_data_flag: "Y",
        status_code: "WS_Open",
        wbs_short_name: code,
        wbs_name: plan.title.slice(0, 100),
        parent_wbs_id: "",
      },
      ...tasks
        .filter((one) => one.group)
        .map((one, index) => ({
          wbs_id: id.get(one.task.id),
          proj_id: 1,
          obs_id: "",
          seq_num: (index + 1) * 10,
          est_wt: 1,
          proj_node_flag: "N",
          sum_data_flag: "N",
          status_code: "WS_Open",
          wbs_short_name: one.task.id,
          wbs_name: one.task.name.slice(0, 100),
          parent_wbs_id: parentWbs(one),
        })),
    ]),
    ...table(
      "RSRC",
      names.map((name, index) => ({
        rsrc_id: index + 1,
        parent_rsrc_id: "",
        clndr_id: 1,
        rsrc_seq_num: index,
        rsrc_name: name,
        rsrc_short_name: name.slice(0, 40),
        def_qty_per_hr: 1,
        cost_qty_type: "QT_Hour",
        ot_factor: "",
        active_flag: "Y",
        auto_compute_act_flag: "Y",
        def_cost_qty_link_flag: "Y",
        ot_flag: "N",
        curr_id: 1,
        rsrc_type: "RT_Labor",
      })),
    ),
    ...table(
      "RSRCRATE",
      names.map((name, index) => ({
        rsrc_rate_id: index + 1,
        rsrc_id: index + 1,
        max_qty_per_hr: gangsNeeded(programme, name),
        cost_per_qty: 0,
        start_date: moment(programme.start),
      })),
    ),
    ...table(
      "TASK",
      work.map((one) => {
        const milestone = one.minutes === 0;
        const starts = milestone && one.task.links.length === 0;
        const own = hours(one.minutes);
        return {
          task_id: id.get(one.task.id),
          proj_id: 1,
          wbs_id: parentWbs(one),
          clndr_id: one.task.calendar + 1,
          phys_complete_pct: 0,
          rev_fdbk_flag: "N",
          est_wt: 1,
          lock_plan_flag: "N",
          auto_compute_act_flag: "Y",
          complete_pct_type: "CP_Drtn",
          task_type: milestone
            ? starts
              ? "TT_Mile"
              : "TT_FinMile"
            : "TT_Task",
          duration_type: "DT_FixedDUR2",
          status_code: "TK_NotStart",
          task_code: one.task.id,
          task_name: one.task.name.slice(0, 120),
          rsrc_id: "",
          total_float_hr_cnt: hours(one.totalFloat),
          free_float_hr_cnt: hours(one.freeFloat),
          remain_drtn_hr_cnt: own,
          act_work_qty: 0,
          remain_work_qty: own * one.task.resources.length,
          target_work_qty: own * one.task.resources.length,
          target_drtn_hr_cnt: own,
          target_equip_qty: 0,
          act_equip_qty: 0,
          remain_equip_qty: 0,
          late_start_date: moment(one.lateStart),
          late_end_date: moment(one.lateFinish),
          early_start_date: moment(one.start),
          early_end_date: moment(one.finish),
          restart_date: moment(one.start),
          reend_date: moment(one.finish),
          target_start_date: moment(one.start),
          target_end_date: moment(one.finish),
          rem_late_start_date: moment(one.lateStart),
          rem_late_end_date: moment(one.lateFinish),
          priority_type: "PT_Normal",
          driving_path_flag: "N",
          ...constraints(one, starts),
        };
      }),
    ),
    ...table(
      "TASKMEMO",
      memos.map((one, index) => ({
        memo_id: index + 1,
        task_id: id.get(one.task.id),
        memo_type_id: 1,
        proj_id: 1,
        task_memo: one.task
          .notes!.replace(/&/gu, "&amp;")
          .replace(/</gu, "&lt;")
          .replace(/>/gu, "&gt;"),
      })),
    ),
    ...table(
      "TASKPRED",
      work
        .flatMap((one) => one.task.links.map((link) => ({ link, one })))
        .map(({ link, one }, index) => ({
          task_pred_id: index + 1,
          task_id: id.get(one.task.id),
          pred_task_id: id.get(link.id),
          proj_id: 1,
          pred_proj_id: 1,
          pred_type: `PR_${link.type}`,
          lag_hr_cnt: hours(Math.round(link.lagDays * dayMinutes)),
        })),
    ),
    ...table(
      "TASKRSRC",
      work
        .filter((one) => one.minutes > 0)
        .flatMap((one) => one.task.resources.map((name) => ({ name, one })))
        .map(({ name, one }, index) => ({
          taskrsrc_id: index + 1,
          task_id: id.get(one.task.id),
          proj_id: 1,
          cost_qty_link_flag: "Y",
          rsrc_id: names.indexOf(name) + 1,
          remain_qty: hours(one.minutes),
          target_qty: hours(one.minutes),
          remain_qty_per_hr: 1,
          target_lag_drtn_hr_cnt: 0,
          target_qty_per_hr: 1,
          act_ot_qty: 0,
          act_reg_qty: 0,
          relag_drtn_hr_cnt: 0,
          cost_per_qty: 0,
          target_cost: 0,
          act_reg_cost: 0,
          act_ot_cost: 0,
          remain_cost: 0,
          restart_date: moment(one.start),
          reend_date: moment(one.finish),
          target_start_date: moment(one.start),
          target_end_date: moment(one.finish),
          rollup_dates_flag: "Y",
          rate_type: "COST_PER_QTY",
          rsrc_type: "RT_Labor",
          cost_per_qty_source_type: "ST_Rsrc",
        })),
    ),
    "%E",
  ];
  return toWindowsLatin1(`${lines.join("\r\n")}\r\n`);
}
