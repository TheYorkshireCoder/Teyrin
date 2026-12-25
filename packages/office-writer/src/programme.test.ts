import assert from "node:assert/strict";
import test from "node:test";

import {
  HOLIDAY_CODES,
  holidayCalendar,
  fitsWindowsLatin1,
  publicHolidays,
  buildProgrammeHtml,
  buildProgrammeWorkbook,
  buildPrimaveraXer,
  buildProjectXml,
  checkProgrammeRequest,
  DAY,
  dayNumber,
  describeProgramme,
  isoDay,
  isoMoment,
  parseFormula,
  parseProgrammePlan,
  readPrimaveraXer,
  readProjectXml,
  readWorkbookView,
  reviseProgramme,
  scheduleProgramme,
  shiftFormula,
  toWindowsLatin1,
  WorkingTime,
  type ScheduledProgrammeV1,
} from "./index.js";

const schedule = (raw: Record<string, unknown>) =>
  scheduleProgramme(
    parseProgrammePlan({ startDate: "2026-04-01", title: "Test", ...raw }),
  );
const at = (programme: ScheduledProgrammeV1, id: string) => {
  const one = programme.tasks.find((entry) => entry.task.id === id)!;
  return `${isoMoment(one.start).slice(0, 16)} ${isoMoment(one.finish).slice(0, 16)}`;
};

test("UK bank holidays fall on the published dates", () => {
  const dates = (region: string, year: number) =>
    publicHolidays(region, year, year).map((one) => isoDay(one.from).slice(5));
  assert.deepEqual(dates("england_wales", 2026), [
    "01-01",
    "04-03",
    "04-06",
    "05-04",
    "05-25",
    "08-31",
    "12-25",
    "12-28",
  ]);
  assert.deepEqual(dates("england_wales", 2022).slice(-2), ["12-26", "12-27"]);
  assert.deepEqual(dates("scotland", 2023), [
    "01-02",
    "01-03",
    "04-07",
    "05-01",
    "05-29",
    "08-07",
    "11-30",
    "12-25",
    "12-26",
  ]);
  assert.ok(dates("northern_ireland", 2025).includes("07-14"));
});

test("dates respect holidays, curing, every link type and lags", () => {
  const programme = schedule({
    bankHolidays: "england_wales",
    tasks: [
      { id: "S", name: "Substructure" },
      { days: 4, id: "A", name: "Dig", parent: "S" },
      { after: ["A"], days: 1, id: "B", name: "Pour", parent: "S" },
      {
        after: ["B"],
        calendar: "every_day",
        days: 7,
        id: "C",
        name: "Cure",
        parent: "S",
      },
      { after: ["C FS+1"], days: 5, id: "D", name: "Brickwork" },
      { after: ["D SS+2"], days: 1, id: "E", name: "Damp course" },
      { after: [{ id: "D", type: "FF" }], days: 2, id: "F", name: "Point" },
      { after: ["D", "E", "F"], days: 0, id: "G", name: "Handover" },
    ],
  });
  // Good Friday (3 April) and Easter Monday (6 April) are not worked.
  assert.equal(at(programme, "A"), "2026-04-01T08:00 2026-04-08T17:00");
  assert.equal(at(programme, "C"), "2026-04-10T08:00 2026-04-16T17:00");
  assert.equal(at(programme, "D"), "2026-04-20T08:00 2026-04-24T17:00");
  assert.equal(at(programme, "E"), "2026-04-22T08:00 2026-04-22T17:00");
  assert.equal(at(programme, "F"), "2026-04-23T08:00 2026-04-24T17:00");
  assert.equal(at(programme, "G"), "2026-04-24T17:00 2026-04-24T17:00");
  assert.equal(at(programme, "S"), "2026-04-01T08:00 2026-04-16T17:00");
  assert.deepEqual(
    programme.tasks.filter((one) => one.critical).map((one) => one.task.id),
    ["S", "A", "B", "C", "D", "F", "G"],
  );
});

/** A repeatable stream of numbers below `n`. */
function numbers(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % n;
  };
}

test("float is exactly how far a task can slip", () => {
  let checked = 0;
  for (let seed = 1; seed <= 60; seed += 1) {
    const random = numbers(seed);
    // Project lets a finish-to-finish link meet a weekend finish on the Friday
    // before, so that link is only exact between tasks on one calendar.
    const mixed = seed % 2 === 0;
    const tasks = Array.from({ length: 14 }, (_, index) => ({
      after: [...new Set(index ? [random(index), random(index)] : [])].map(
        (before) => ({
          id: `T${before}`,
          lagDays: random(3) ? 0 : random(5),
          type: random(3) ? "FS" : mixed ? "SS" : ["SS", "FF"][random(2)],
        }),
      ),
      days: 1 + random(12),
      id: `T${index}`,
      name: `Task ${index}`,
      ...(!mixed || random(4)
        ? {}
        : { calendar: ["every_day", "Six day"][random(2)] }),
    }));
    const plan = {
      bankHolidays: "england_wales",
      calendars: [
        {
          name: "Six day",
          workingDays: ["mon", "tue", "wed", "thu", "fri", "sat"],
        },
      ],
      tasks,
    };
    const programme = schedule(plan);
    for (const one of programme.tasks) {
      const time = new WorkingTime(
        programme.plan.calendars[one.task.calendar]!,
      );
      const delayed = (day: number) =>
        schedule({
          ...plan,
          tasks: tasks.map((task) =>
            task.id === one.task.id
              ? { ...task, startNoEarlierThan: isoDay(day) }
              : task,
          ),
        }).finish;
      const last = Math.floor(one.lateStart / DAY);
      const next = Math.floor(time.nextStart((last + 1) * DAY) / DAY);
      assert.equal(delayed(last), programme.finish, `${seed} ${one.task.id}`);
      assert.ok(delayed(next) > programme.finish, `${seed} ${one.task.id}`);
      checked += 1;
    }
  }
  assert.equal(checked, 840);
});

test("a missed deadline shows as negative float and in plain words", () => {
  const programme = schedule({
    tasks: [
      { days: 10, id: "A", name: "Work" },
      {
        after: ["A"],
        days: 0,
        deadline: "2026-04-10",
        id: "B",
        name: "Completion",
      },
    ],
  });
  assert.equal(programme.tasks[0]!.totalFloat, -2 * 480);
  assert.match(
    programme.warnings.join(" "),
    /B \(Completion\) finishes 2026-04-14, 2 working days after its deadline of 2026-04-10/u,
  );
});

test("mistakes come back as instructions", () => {
  const task = (id: string, more = {}) => ({ days: 1, id, name: id, ...more });
  const refused = (tasks: unknown, reason: RegExp, more = {}) =>
    assert.throws(() => schedule({ tasks, ...more }), reason);
  refused(
    [
      task("A", { after: ["C"] }),
      task("B", { after: ["A"] }),
      task("C", { after: ["B"] }),
    ],
    /in a loop: A then B then C then A/u,
  );
  refused([task("A", { after: ["Z"] })], /follows Z, which does not exist/u);
  refused(
    [task("G"), task("A", { parent: "G" }), task("B", { after: ["G"] })],
    /follows G, which is a group/u,
  );
  refused([task("A"), task("A")], /Two tasks have the id A/u);
  refused(
    [task("A", { parent: "B" }), task("B", { parent: "A" })],
    /contain each other/u,
  );
  refused([task("A", { calendar: "nights" })], /uses the calendar "nights"/u);
  refused([task("A")], /real date/u, { startDate: "2026-02-30" });
  refused([], /tasks is empty/u);
});

test("ids that look like links, or hold a dash, are read whole", () => {
  const programme = schedule({
    tasks: [
      { days: 1, id: "GLASS", name: "Glazing" },
      { days: 1, id: "A-10", name: "Doors" },
      { after: ["GLASS", "A-10 SS+3"], days: 1, id: "END", name: "Snag" },
    ],
  });
  assert.deepEqual(programme.plan.tasks[2]!.links, [
    { id: "GLASS", lagDays: 0, type: "FS" },
    { id: "A-10", lagDays: 3, type: "SS" },
  ]);
});

const SAMPLE = {
  assumptions: ["One gang per trade"],
  bankHolidays: "england_wales",
  tasks: [
    { id: "S", name: "Substructure & <drains>" },
    {
      days: 4,
      id: "A",
      name: "Dig – 600mm",
      notes: 'See "A-100"',
      parent: "S",
      resources: ["Groundworkers"],
    },
    {
      after: ["A SS+2"],
      calendar: "every_day",
      days: 2,
      deadline: "2026-05-01",
      id: "B",
      name: "Cure",
      parent: "S",
      startNoEarlierThan: "2026-04-11",
    },
    { after: ["A", "B"], days: 0, id: "C", name: "Complete" },
  ],
  title: "Mill Lane | Extension",
};

test("Microsoft Project XML carries dates, links, calendars and trades", () => {
  const xml = buildProjectXml(schedule(SAMPLE));
  assert.match(
    xml,
    /<Project xmlns="http:\/\/schemas\.microsoft\.com\/project">/u,
  );
  assert.match(xml, /<Title>Mill Lane - Extension<\/Title>/u);
  assert.match(xml, /<Name>Substructure &amp; &lt;drains&gt;<\/Name>/u);
  assert.match(
    xml,
    /<PredecessorLink><PredecessorUID>2<\/PredecessorUID><Type>3<\/Type><CrossProject>0<\/CrossProject><LinkLag>9600<\/LinkLag><LagFormat>7<\/LagFormat>/u,
  );
  assert.match(xml, /<Duration>PT32H0M0S<\/Duration>/u);
  assert.match(xml, /<ConstraintType>4<\/ConstraintType><CalendarUID>2</u);
  assert.match(xml, /<Name>Good Friday<\/Name>/u);
  // Without its own calendar a trade would be booked through bank holidays.
  assert.match(
    xml,
    /<Name>Groundworkers<\/Name><IsBaseCalendar>0<\/IsBaseCalendar><BaseCalendarUID>1</u,
  );
  // Only holidays near the programme, not a decade of them.
  assert.ok(!xml.includes("2029-"));
});

test("P6 XER has matching columns, codes and Windows characters", () => {
  const bytes = buildPrimaveraXer(schedule(SAMPLE));
  const text = Buffer.from(bytes).toString("latin1");
  const rows = text.trimEnd().split("\r\n");
  assert.equal(rows.at(-1), "%E");
  let fields = 0;
  for (const row of rows) {
    const cells = row.split("\t");
    if (cells[0] === "%F") fields = cells.length;
    if (cells[0] === "%R") assert.equal(cells.length, fields, row);
  }
  assert.ok(text.includes("Dig \u0096 600mm"));
  assert.match(text, /\tPR_SS\t16(?:\r|\t)/u);
  assert.ok(text.includes(`(d|${dayNumber("2026-04-03") + 25_569})`));
  assert.match(text, /CS_MSOA\t2026-04-11 08:00\tCS_MEOB\t2026-05-01 17:00/u);
  assert.deepEqual([...toWindowsLatin1("£€ł中")], [163, 128, 63, 63]);
});

test("a programme read back from its Project XML has the same dates", () => {
  const first = schedule(SAMPLE);
  const { leftOut, request } = readProjectXml(buildProjectXml(first));
  const again = scheduleProgramme(parseProgrammePlan(request));
  assert.deepEqual(leftOut, []);
  assert.deepEqual(describeProgramme(again), describeProgramme(first));
});

test("changing a programme updates, adds and removes only what is asked", () => {
  const { request } = readProjectXml(buildProjectXml(schedule(SAMPLE)));
  const revised = scheduleProgramme(
    parseProgrammePlan(
      reviseProgramme(request, {
        remove: ["B"],
        tasks: [
          { days: 10, id: "A" },
          { after: ["A"], days: 1, id: "D", name: "Inspect", parent: "S" },
        ],
      }),
    ),
  );
  assert.deepEqual(
    revised.tasks.map((one) => one.task.id),
    ["S", "A", "D", "C"],
  );
  assert.match(describeProgramme(revised).join("\n"), /A .*10d/u);
  assert.throws(
    () => reviseProgramme(request, { remove: ["nope"] }),
    /no task nope/u,
  );
  assert.throws(
    () =>
      readProjectXml(
        '<!DOCTYPE x [<!ENTITY a "b">]><Project xmlns="http://schemas.microsoft.com/project"/>',
      ),
    /./u,
  );
});

test("the bar chart shows names as text, never as markup", () => {
  const html = buildProgrammeHtml(
    schedule({
      ...SAMPLE,
      assumptions: ["<img src=x onerror=alert(1)>"],
      title: "<script>alert(1)</script>",
    }),
  );
  assert.ok(html.includes("Substructure &amp; &lt;drains&gt;"));
  assert.ok(!/<script|<img|https?:\/\/(?!www\.w3\.org)/iu.test(html));
});

test("the Excel chart puts each bar on its dates and keeps text as text", () => {
  const programme = schedule({
    assumptions: ["=1+1"],
    tasks: [
      { id: "S", name: "Shell" },
      { days: 5, id: "A", name: '=HYPERLINK("x")', parent: "S" },
      { after: ["A"], days: 10, id: "B", name: "Walls & <roof>", parent: "S" },
      { after: ["A"], days: 2, id: "C", name: "Side job" },
      { after: ["B", "C"], days: 0, id: "Z", name: "Done" },
    ],
    title: "Test & <plan>",
  });
  const bytes = buildProgrammeWorkbook(programme);
  assert.deepEqual(buildProgrammeWorkbook(programme), bytes);
  const [sheet, basis] = readWorkbookView(bytes).sheets;
  assert.equal(sheet!.name, "Programme");
  assert.equal(basis!.name, "Basis");
  const cells = new Map(
    sheet!.rows.flatMap((row) =>
      row.cells.map((cell) => [`${row.row}:${cell.column}`, cell] as const),
    ),
  );
  const first = 13;
  const days = Array.from(
    { length: 30 },
    (_, index) => Math.floor(programme.start / DAY) + index,
  );
  programme.tasks.forEach((one, index) => {
    const row = 5 + index;
    assert.equal(cells.get(`${row}:1`)?.text, one.task.id);
    if (one.minutes === 0) return;
    days.forEach((day, column) => {
      const cell = cells.get(`${row}:${first + column}`);
      if (!cell) return;
      const working =
        day >= Math.floor(one.start / DAY) &&
        day <= Math.floor(one.finish / DAY);
      assert.equal(
        sheet!.styles[cell.style]?.fill !== undefined,
        working,
        `${one.task.id} on ${isoDay(day)}`,
      );
    });
  });
  const name = cells.get("6:2")!;
  assert.equal(name.text.trim(), '=HYPERLINK("x")');
  assert.equal(name.formula, undefined);
  assert.equal(cells.get("7:2")!.text.trim(), "Walls & <roof>");
  assert.deepEqual(
    [5, 6, 7, 8, 9].map((row) => cells.get(`${row}:3`)?.text),
    ["1", "1.1", "1.2", "2", "3"],
  );
});

test("long programmes use weeks, then months, and stay quick to open", () => {
  for (const [days, most] of [
    [200, 60],
    [1_500, 100],
  ] as const) {
    const bytes = buildProgrammeWorkbook(
      schedule({
        tasks: Array.from({ length: 400 }, (_, index) => ({
          ...(index ? { after: [`T${index - 1} SS`] } : {}),
          days,
          id: `T${index}`,
          name: `Task ${index}`,
        })),
      }),
    );
    const from = performance.now();
    const [sheet] = readWorkbookView(bytes).sheets;
    assert.ok(performance.now() - from < 5_000);
    assert.ok(sheet!.rows.length >= 400);
    assert.ok(sheet!.columns.length + sheet!.moreColumns <= most);
  }
});

test("a programme with no links or a wrong Easter is sent back", () => {
  const tasks = ["A", "B", "C", "D", "E"].map((id) => ({ days: 2, id }));
  assert.throws(
    () => checkProgrammeRequest({ tasks }, true),
    /5 of 5 activities have nothing before them/u,
  );
  // A change to an existing programme may touch any few activities.
  checkProgrammeRequest({ tasks }, false);
  checkProgrammeRequest(
    { tasks: tasks.map((one, at) => (at ? { ...one, after: ["A"] } : one)) },
    true,
  );
  const closed = (from: string) => ({
    holidays: [{ from, name: "Good Friday" }],
  });
  assert.throws(
    () => checkProgrammeRequest(closed("2027-04-09"), true),
    /Good Friday 2027 is 2027-03-26/u,
  );
  checkProgrammeRequest(closed("2027-03-26"), true);
  assert.throws(
    () => checkProgrammeRequest({ deadline: "2027-08-27" }, true),
    /completion milestone/u,
  );
});

test("public holidays elsewhere fall on the published dates", () => {
  const days = (region: string, year: number) =>
    publicHolidays(region, year, year).map((one) => isoDay(one.from).slice(5));
  assert.equal(
    days("US", 2026).join(" "),
    "01-01 01-19 02-16 05-25 06-19 07-03 09-07 10-12 11-11 11-26 12-25",
  );
  assert.equal(
    days("DE-BY", 2026).join(" "),
    "01-01 01-06 04-03 04-06 05-01 05-14 05-25 06-04 12-25",
  );
  assert.equal(
    days("AU-NSW", 2026).join(" "),
    "01-01 01-26 04-03 04-06 04-27 06-08 10-05 12-25 12-28",
  );
  // The moon turned at four minutes to midnight in Beijing in 2027.
  assert.equal(days("HK", 2027).slice(1, 3).join(" "), "02-08 02-09");
  assert.ok(days("KR", 2028).includes("01-27"));
  assert.ok(days("CN", 2030).includes("02-04"));
  // Friday is a day off there and Sunday is not.
  assert.deepEqual(holidayCalendar("AE")!.workingDays, [1, 2, 3, 4, 5]);
  assert.deepEqual(holidayCalendar("SA")!.workingDays, [0, 1, 2, 3, 4]);
  assert.match(holidayCalendar("SA")!.caution!, /moon/u);
  for (const code of HOLIDAY_CODES) {
    const found = days(code, 2027);
    assert.ok(found.length >= 3, code);
    assert.equal(new Set(found).size, found.length, code);
  }
  assert.throws(
    () =>
      schedule({
        publicHolidays: "ZZ",
        tasks: [{ days: 1, id: "A", name: "A" }],
      }),
    /no public holiday calendar/u,
  );
});

test("a programme abroad keeps its country, paper and language", () => {
  const programme = schedule({
    labels: { Activity: "Vorgang", Critical: "Kritisch", Page: "Seite" },
    language: "de",
    publicHolidays: "DE-BY",
    startDate: "2026-12-14",
    tasks: [
      { days: 20, id: "A", name: "Mauerwerk" },
      { after: ["A"], days: 0, id: "B", name: "Fertigstellung" },
    ],
  });
  const html = buildProgrammeHtml(programme);
  assert.match(html, /<html lang="de">/u);
  assert.match(html, />Vorgang</u);
  assert.match(html, /Dez/u);
  assert.match(html, /size: A3 landscape/u);
  const xml = buildProjectXml(programme);
  assert.match(xml, /<CurrencyCode>EUR</u);
  const { request } = readProjectXml(xml);
  assert.equal(request["publicHolidays"], "DE-BY");
  const american = schedule({
    publicHolidays: "US",
    tasks: [{ days: 5, id: "A", name: "Framing" }],
  });
  assert.match(buildProgrammeHtml(american), /size: 17in 11in/u);
  assert.match(buildProjectXml(american), /<CurrencySymbol>\$</u);
  assert.equal(fitsWindowsLatin1("Fenêtre"), true);
  assert.equal(fitsWindowsLatin1("أعمال الحفر"), false);
});

test("a copied formula moves only the references without a $", () => {
  const moved = shiftFormula(parseFormula("AND($F5<M$4+7,Z9>1)")!, 2, 3);
  const refs = JSON.stringify(moved).match(/"value":"[A-Z]+\d+"/gu);
  assert.deepEqual(refs, ['"value":"F8"', '"value":"O4"', '"value":"AB12"']);
});

test("the path to the finish is traced through a weekend's float", () => {
  const programme = schedule({
    tasks: [
      { days: 2, id: "A", name: "Screed" },
      // Dries from Friday 3 April to Friday 10 April; work restarts Monday.
      { after: ["A"], calendar: "every_day", days: 8, id: "B", name: "Dry" },
      { after: ["B"], days: 1, id: "C", name: "Floor" },
      { after: ["A"], days: 1, id: "D", name: "Paint" },
      { after: ["C", "D"], days: 0, id: "E", name: "Finish" },
    ],
  });
  const ids = (pick: (one: (typeof programme.tasks)[number]) => boolean) =>
    programme.tasks.filter(pick).map((one) => one.task.id);
  assert.deepEqual(
    ids((one) => one.critical),
    ["C", "E"],
  );
  assert.deepEqual(
    ids((one) => one.driving),
    ["A", "B", "C", "E"],
  );
});

test("a programme read back from its P6 file has the same dates", () => {
  const first = schedule(SAMPLE);
  const text = new TextDecoder("windows-1252").decode(buildPrimaveraXer(first));
  const { leftOut, request } = readPrimaveraXer(text);
  const again = scheduleProgramme(parseProgrammePlan(request));
  assert.deepEqual(leftOut, []);
  assert.deepEqual(
    describeProgramme(again).sort(),
    describeProgramme(first).sort(),
  );
});

test("a P6 file made elsewhere is read as P6 writes it", () => {
  const row = (...cells: string[]) => `%R\t${cells.join("\t")}`;
  const day = (number: number, shifts: string) =>
    `(0||${number}()(\u007F\u007F  ${shifts}))`;
  const shift = "(0||0(s|07:00|f|12:00)())(0||1(s|12:30|f|17:30)())";
  const week = [1, 2, 3, 4, 5, 6, 7]
    .map((number) => day(number, number > 1 && number < 7 ? shift : ""))
    .join("");
  const { leftOut, request } = readPrimaveraXer(
    [
      "ERMHDR\t19.12\t2026-01-05\tProject\tadmin\tAdmin\tdb\tProject Management\tAED",
      "%T\tPROJECT",
      "%F\tproj_id\tproj_short_name\tclndr_id\tplan_start_date\tlast_recalc_date\texport_flag",
      row("9", "DXB-1", "5", "2026-01-05 07:00", "2026-01-12 07:00", "Y"),
      "%T\tCALENDAR",
      "%F\tclndr_id\tclndr_name\tday_hr_cnt\tclndr_data",
      row(
        "5",
        "Standard",
        "10",
        `(0||CalendarData()((0||DaysOfWeek()(${week}))(0||Exceptions()((0||0(d|46037)())(0||1(d|46038)())(0||2(d|46039)((0||0(s|07:00|f|12:00)()))))))`,
      ),
      "%T\tPROJWBS",
      "%F\twbs_id\tproj_id\tseq_num\tproj_node_flag\twbs_short_name\twbs_name\tparent_wbs_id",
      row("1", "9", "0", "Y", "DXB-1", "Marina tower", ""),
      row("3", "9", "20", "N", "SUP", "Superstructure", "1"),
      row("2", "9", "10", "N", "SUB", "Substructure", "1"),
      row("4", "9", "30", "N", "OLD", "Empty", "1"),
      "%T\tTASK",
      "%F\ttask_id\tproj_id\twbs_id\tclndr_id\ttask_type\tstatus_code\ttask_code\ttask_name\ttarget_drtn_hr_cnt\tcstr_type\tcstr_date",
      row(
        "11",
        "9",
        "2",
        "5",
        "TT_Task",
        "TK_NotStart",
        "A1000",
        "Piling",
        "100",
        "",
        "",
      ),
      row(
        "12",
        "9",
        "3",
        "5",
        "TT_Task",
        "TK_NotStart",
        "A1010",
        "Core walls",
        "50",
        "CS_ALAP",
        "",
      ),
      row(
        "13",
        "9",
        "3",
        "5",
        "TT_FinMile",
        "TK_NotStart",
        "A1020",
        "Complete",
        "0",
        "CS_MEOB",
        "2026-03-01 17:30",
      ),
      row(
        "14",
        "9",
        "3",
        "5",
        "TT_LOE",
        "TK_NotStart",
        "A1030",
        "Management",
        "0",
        "",
        "",
      ),
      "%T\tTASKPRED",
      "%F\ttask_pred_id\ttask_id\tpred_task_id\tpred_type\tlag_hr_cnt",
      row("1", "12", "11", "PR_SS", "20"),
      row("2", "13", "12", "PR_FS", "0"),
      row("3", "13", "14", "PR_FS", "0"),
      "%E",
    ].join("\r\n"),
  );
  const programme = scheduleProgramme(parseProgrammePlan(request));
  assert.equal(request["startDate"], "2026-01-12");
  assert.deepEqual(request["holidays"], [
    { from: "2026-01-15", name: "Holiday", to: "2026-01-16" },
  ]);
  assert.deepEqual(request["workingHours"], [
    { from: "07:00", to: "12:00" },
    { from: "12:30", to: "17:30" },
  ]);
  assert.deepEqual(
    programme.tasks.map((one) => one.task.id),
    ["SUB", "A1000", "SUP", "A1010", "A1020"],
  );
  assert.equal(at(programme, "A1000"), "2026-01-12T07:00 2026-01-27T17:30");
  assert.equal(at(programme, "A1010"), "2026-01-14T07:00 2026-01-22T17:30");
  assert.equal(leftOut.length, 4);
});
