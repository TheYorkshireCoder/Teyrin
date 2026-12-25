import { DocumentPlanError } from "../plan.js";
import { DAY, isoDay, WorkingTime } from "./calendar.js";
import type { ProgrammePlanV1, ProgrammeTaskV1 } from "./plan.js";

export interface ScheduledTaskV1 {
  readonly critical: boolean;
  readonly depth: number;
  /**
   * On the path that sets the finish date. Wider than critical: work that
   * ends just before a weekend has a little float and still drives.
   */
  readonly driving: boolean;
  readonly finish: number;
  /** Working minutes this can slip before the next task moves. */
  readonly freeFloat: number;
  readonly group: boolean;
  readonly lateFinish: number;
  readonly lateStart: number;
  readonly minutes: number;
  /** The first working moment on or after its earliest allowed start. */
  readonly pinned?: number;
  readonly start: number;
  readonly task: ProgrammeTaskV1;
  /** Working minutes this can slip before the finish, or a deadline, moves. */
  readonly totalFloat: number;
}

export interface ScheduledProgrammeV1 {
  readonly finish: number;
  readonly plan: ProgrammePlanV1;
  readonly start: number;
  readonly tasks: readonly ScheduledTaskV1[];
  /** Things a planner would question, in plain words. */
  readonly warnings: readonly string[];
}

interface Dates {
  finish: number;
  start: number;
}

function names(ids: readonly string[]): string {
  return ids.length > 12
    ? `${ids.slice(0, 12).join(", ")} and ${ids.length - 12} more`
    : ids.join(", ");
}

/** Tasks with every predecessor first, or a plain account of the loop. */
function inOrder(
  tasks: readonly ProgrammeTaskV1[],
): readonly ProgrammeTaskV1[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const waiting = new Map(tasks.map((task) => [task.id, task.links.length]));
  const after = new Map<string, string[]>();
  for (const task of tasks)
    for (const link of task.links)
      after.set(link.id, [...(after.get(link.id) ?? []), task.id]);
  const ready = tasks.filter((task) => task.links.length === 0);
  const order: ProgrammeTaskV1[] = [];
  for (let at = 0; at < ready.length; at += 1) {
    const task = ready[at]!;
    order.push(task);
    for (const id of after.get(task.id) ?? []) {
      const left = waiting.get(id)! - 1;
      waiting.set(id, left);
      if (left === 0) ready.push(byId.get(id)!);
    }
  }
  if (order.length === tasks.length) return order;
  const stuck = (id: string) => (waiting.get(id) ?? 0) > 0;
  const path: string[] = [];
  let id = tasks.find((task) => stuck(task.id))!.id;
  while (!path.includes(id)) {
    path.push(id);
    id = byId.get(id)!.links.find((link) => stuck(link.id))!.id;
  }
  const loop = [...path.slice(path.indexOf(id)), id].toReversed();
  throw new DocumentPlanError(
    `These tasks follow each other in a loop: ${loop.join(" then ")}. Remove one of the links.`,
  );
}

/**
 * Works out every date, float and the critical path (the critical path
 * method). The rules are Microsoft Project's: a lag is counted on the later
 * task's calendar, and a milestone falls when the work before it finishes.
 */
export function scheduleProgramme(plan: ProgrammePlanV1): ScheduledProgrammeV1 {
  const times = plan.calendars.map((calendar) => new WorkingTime(calendar));
  const dayMinutes = times[0]!.dayMinutes;
  const groups = new Set(
    plan.tasks.flatMap((task) =>
      task.parent === undefined ? [] : [task.parent],
    ),
  );
  const work = plan.tasks.filter((task) => !groups.has(task.id));
  if (work.length === 0)
    throw new DocumentPlanError("Every task is a group with nothing in it.");
  const timeOf = (task: ProgrammeTaskV1) => times[task.calendar]!;
  const minutesOf = (task: ProgrammeTaskV1) =>
    Math.round(task.days * dayMinutes);
  const order = inOrder(work);
  const projectStart = times[0]!.nextStart(plan.start * DAY);

  const pinned = (task: ProgrammeTaskV1) =>
    task.startNoEarlierThan === undefined
      ? undefined
      : timeOf(task).nextStart(task.startNoEarlierThan * DAY);

  const early = new Map<string, Dates>();
  const drivers = new Map<string, string[]>();
  for (const task of order) {
    const time = timeOf(task);
    const minutes = minutesOf(task);
    const starts = [projectStart];
    const bounds: { at: number; id: string }[] = [];
    const allowed = pinned(task);
    if (allowed !== undefined) starts.push(allowed);
    for (const link of task.links) {
      const before = early.get(link.id)!;
      const from = link.type[0] === "F" ? before.finish : before.start;
      const at = time.add(from, link.lagDays * dayMinutes);
      const bound = link.type[1] === "S" ? at : time.add(at, -minutes);
      starts.push(bound);
      bounds.push({ at: bound, id: link.id });
    }
    const at = Math.max(...starts);
    // A milestone stays at the end of the day its last task finishes.
    const start =
      minutes === 0 && time.previousEnd(at) === at ? at : time.nextStart(at);
    early.set(task.id, { finish: time.add(start, minutes), start });
    drivers.set(
      task.id,
      bounds
        .filter((one) => one.at === at || time.nextStart(one.at) === start)
        .map((one) => one.id),
    );
  }
  const finish = Math.max(...[...early.values()].map((dates) => dates.finish));
  const driving = new Set<string>();
  const trace = work
    .filter((task) => early.get(task.id)!.finish === finish)
    .map((task) => task.id);
  for (let id = trace.pop(); id !== undefined; id = trace.pop()) {
    if (driving.has(id)) continue;
    driving.add(id);
    trace.push(...drivers.get(id)!);
  }

  const after = new Map<
    string,
    { link: ProgrammeTaskV1["links"][number]; task: ProgrammeTaskV1 }[]
  >();
  for (const task of work)
    for (const link of task.links)
      after.set(link.id, [...(after.get(link.id) ?? []), { link, task }]);
  const late = new Map<string, Dates>();
  const free = new Map<string, number>();
  for (const task of order.toReversed()) {
    const time = timeOf(task);
    const minutes = minutesOf(task);
    const own = early.get(task.id)!;
    const finishes = [finish];
    if (task.deadline !== undefined)
      finishes.push(time.previousEnd((task.deadline + 1) * DAY));
    const gaps: number[] = [];
    for (const { link, task: next } of after.get(task.id) ?? []) {
      const nextTime = timeOf(next);
      const lag = link.lagDays * dayMinutes;
      const nextLate = late.get(next.id)!;
      const nextEarly = early.get(next.id)!;
      const toStart = link.type[1] === "S";
      const at = nextTime.add(toStart ? nextLate.start : nextLate.finish, -lag);
      const room = nextTime.add(
        toStart ? nextEarly.start : nextEarly.finish,
        -lag,
      );
      if (link.type[0] === "F") {
        finishes.push(at);
        gaps.push(time.between(own.finish, room));
      } else {
        // A later task may start on a day this one can't, so this must have
        // started the working day before.
        const begin =
          time.nextStart(at) === at || time.previousEnd(at) === at
            ? at
            : time.add(time.previousEnd(at), -dayMinutes);
        finishes.push(time.add(begin, minutes));
        gaps.push(time.between(own.start, room));
      }
    }
    const last = Math.min(...finishes);
    const lateFinish =
      minutes === 0 && time.nextStart(last) === last
        ? last
        : time.previousEnd(last);
    late.set(task.id, {
      finish: lateFinish,
      start: time.add(lateFinish, -minutes),
    });
    free.set(
      task.id,
      Math.max(
        0,
        gaps.length ? Math.min(...gaps) : time.between(own.finish, finish),
      ),
    );
  }

  const scheduled = new Map<string, ScheduledTaskV1>();
  const depths = new Map<string, number>();
  for (const task of plan.tasks)
    depths.set(
      task.id,
      task.parent === undefined ? 0 : depths.get(task.parent)! + 1,
    );
  for (const task of work) {
    const own = early.get(task.id)!;
    const latest = late.get(task.id)!;
    const time = timeOf(task);
    const totalFloat = Math.min(
      time.between(own.start, latest.start),
      time.between(own.finish, latest.finish),
    );
    const allowed = pinned(task);
    scheduled.set(task.id, {
      ...(allowed === undefined ? {} : { pinned: allowed }),
      critical: totalFloat <= 0,
      depth: depths.get(task.id)!,
      driving: driving.has(task.id),
      finish: own.finish,
      freeFloat: free.get(task.id)!,
      group: false,
      lateFinish: latest.finish,
      lateStart: latest.start,
      minutes: minutesOf(task),
      start: own.start,
      task,
      totalFloat,
    });
  }
  for (const group of plan.tasks.toReversed()) {
    if (!groups.has(group.id)) continue;
    const inside = plan.tasks
      .filter((task) => task.parent === group.id)
      .map((task) => scheduled.get(task.id)!);
    const start = Math.min(...inside.map((one) => one.start));
    const end = Math.max(...inside.map((one) => one.finish));
    scheduled.set(group.id, {
      critical: inside.some((one) => one.critical),
      depth: depths.get(group.id)!,
      driving: inside.some((one) => one.driving),
      finish: end,
      freeFloat: Math.min(...inside.map((one) => one.freeFloat)),
      group: true,
      lateFinish: Math.max(...inside.map((one) => one.lateFinish)),
      lateStart: Math.min(...inside.map((one) => one.lateStart)),
      minutes: times[0]!.between(start, end),
      start,
      task: group,
      totalFloat: Math.min(...inside.map((one) => one.totalFloat)),
    });
  }

  const warnings: string[] = [];
  const first = order.filter(
    (task) =>
      task.links.length === 0 && early.get(task.id)!.start > projectStart,
  );
  const loose = work.filter(
    (task) => task.links.length === 0 && !first.includes(task),
  );
  if (loose.length > 1)
    warnings.push(
      `Nothing comes before ${names(loose.map((task) => task.id))}, so they all start on day one.`,
    );
  if (first.length)
    warnings.push(
      `${names(first.map((task) => task.id))} start on a fixed date with nothing before them.`,
    );
  const ends = work.filter((task) => !after.has(task.id));
  if (ends.length > 1)
    warnings.push(
      `Nothing follows ${names(ends.map((task) => task.id))}, so a delay to them would not show. Link them to the completion milestone.`,
    );
  const leads = work.filter((task) =>
    task.links.some((link) => link.lagDays < 0),
  );
  if (leads.length)
    warnings.push(
      `${names(leads.map((task) => task.id))} overlap${leads.length === 1 ? "s" : ""} the task before with a negative lag, which some clients reject.`,
    );
  const long = work.filter((task) => task.days > 30 && task.calendar === 0);
  if (long.length)
    warnings.push(
      `${names(long.map((task) => task.id))} last over 30 working days. Consider splitting them.`,
    );
  for (const task of work) {
    if (task.deadline === undefined) continue;
    const own = scheduled.get(task.id)!;
    const due = timeOf(task).previousEnd((task.deadline + 1) * DAY);
    if (own.finish <= due) continue;
    warnings.push(
      `${task.id} (${task.name}) finishes ${isoDay(Math.floor((own.finish - 1) / DAY))}, ${Math.ceil(times[0]!.between(due, own.finish) / dayMinutes)} working days after its deadline of ${isoDay(task.deadline)}.`,
    );
  }
  if (Math.floor(projectStart / DAY) !== plan.start)
    warnings.push(
      `${isoDay(plan.start)} is not a working day, so work starts ${isoDay(Math.floor(projectStart / DAY))}.`,
    );
  return {
    finish,
    plan,
    start: projectStart,
    tasks: plan.tasks.map((task) => scheduled.get(task.id)!),
    warnings,
  };
}
