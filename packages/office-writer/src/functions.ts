import {
  compareScalars,
  dateToExcelSerial,
  daysInMonth,
  evaluateCell,
  evaluateExpr,
  exactMatch,
  excelSerialToDate,
  flattenNumbers,
  FormulaError,
  isRange,
  matchesCriteria,
  RecursionGuardError,
  requireArity,
  requireScalar,
  roundFloat,
  toBoolean,
  toNumber,
  toRange,
  toText,
  type EvalContext,
  type EvalValue,
  type Expr,
  type RangeValue,
  type Scalar,
} from "./cells.js";
import { formatCellNumber } from "./number-format.js";

/*
 * The second half of the formula calculator: statistics, several-condition
 * totals, loans, dates and text. The evaluator in cells.ts calls this for any
 * name it does not handle itself.
 */

/** Functions Excel stores with a prefix. Without it Excel shows #NAME?. */
const NEWER_FUNCTIONS = new Set([
  "CEILING.MATH",
  "CONCAT",
  "DAYS",
  "FLOOR.MATH",
  "IFNA",
  "IFS",
  "MAXIFS",
  "MINIFS",
  "MODE.SNGL",
  "PERCENTILE.INC",
  "QUARTILE.INC",
  "RANK.AVG",
  "RANK.EQ",
  "STDEV.P",
  "STDEV.S",
  "SWITCH",
  "TEXTJOIN",
  "VAR.P",
  "VAR.S",
  "XLOOKUP",
  "XOR",
]);

const FUNCTION_NAME = /([A-Za-z_][A-Za-z0-9_.]*)(?=\()/gu;

/** Applies a change to the function names of a formula, never inside quotes. */
function mapFunctionNames(
  formula: string,
  change: (name: string) => string,
): string {
  return formula
    .split(/("(?:[^"]|"")*"|'(?:[^']|'')*')/u)
    .map((part, index) =>
      index % 2 === 1 ? part : part.replace(FUNCTION_NAME, change),
    )
    .join("");
}

/** The formula as Excel stores it, with newer functions prefixed. */
export function toStoredFormula(formula: string): string {
  return mapFunctionNames(formula, (name) =>
    NEWER_FUNCTIONS.has(name.toUpperCase()) ? `_xlfn.${name}` : name,
  );
}

/** The formula as a person types it, without Excel's storage prefixes. */
export function fromStoredFormula(formula: string): string {
  return mapFunctionNames(formula, (name) =>
    name.replace(/^(?:_xlfn\.|_xlws\.)+/iu, ""),
  );
}

const CORE_FUNCTIONS =
  "ABS AND AVERAGE AVERAGEIF CONCAT CONCATENATE COUNT COUNTA COUNTIF DATE DATEDIF DAY EOMONTH FALSE IF IFERROR INDEX INT ISBLANK ISNUMBER LEFT LEN LOWER MATCH MAX MID MIN MOD MONTH NOT OR POWER RIGHT ROUND ROUNDDOWN ROUNDUP SQRT SUM SUMIF TODAY TRIM TRUE UPPER VLOOKUP XLOOKUP YEAR";
const MORE_FUNCTIONS =
  "AVERAGEIFS CEILING CEILING.MATH CHOOSE COLUMNS COUNTBLANK COUNTIFS DAYS EDATE EXACT EXP FIND FLOOR FLOOR.MATH FV HLOOKUP IFNA IFS IPMT IRR ISERROR ISEVEN ISNA ISODD ISTEXT LARGE LN LOG LOG10 MAXIFS MEDIAN MINIFS MODE MODE.SNGL MROUND NETWORKDAYS NPER NPV PERCENTILE PERCENTILE.INC PI PMT PPMT PRODUCT PROPER PV QUARTILE QUARTILE.INC RANK RANK.AVG RANK.EQ REPT ROW ROWS SEARCH SIGN SLN SMALL STDEV STDEV.P STDEV.S STDEVP SUBSTITUTE SUBTOTAL SUMIFS SUMPRODUCT SWITCH TEXT TEXTJOIN TRUNC VALUE VAR VAR.P VAR.S VARP WEEKDAY WORKDAY XOR";

/** Every function Teyrin can work out itself. */
export const SUPPORTED_FUNCTIONS: ReadonlySet<string> = new Set(
  `${CORE_FUNCTIONS} ${MORE_FUNCTIONS}`.split(" "),
);

/** Function names in a formula that Teyrin cannot work out, so cannot check. */
export function unsupportedFunctions(formula: string): readonly string[] {
  const found = new Set<string>();
  mapFunctionNames(fromStoredFormula(formula), (name) => {
    const upper = name.toUpperCase();
    if (!SUPPORTED_FUNCTIONS.has(upper)) found.add(upper);
    return name;
  });
  return [...found];
}

function scalarArg(args: readonly Expr[], at: number, ctx: EvalContext) {
  return requireScalar(evaluateExpr(args[at]!, ctx));
}

function numberArg(
  args: readonly Expr[],
  at: number,
  ctx: EvalContext,
  fallback?: number,
): number {
  const arg = args[at];
  if (fallback !== undefined && (!arg || arg.type === "omitted"))
    return fallback;
  if (!arg) throw new FormulaError("#VALUE!");
  return toNumber(requireScalar(evaluateExpr(arg, ctx)));
}

function rangeArg(
  args: readonly Expr[],
  at: number,
  ctx: EvalContext,
): RangeValue {
  return toRange(evaluateExpr(args[at]!, ctx), args[at]);
}

function sorted(numbers: readonly number[]): number[] {
  return [...numbers].sort((a, b) => a - b);
}

/** The value a share of the way through a sorted list, as Excel's PERCENTILE. */
function percentile(numbers: readonly number[], share: number): number {
  if (numbers.length === 0 || share < 0 || share > 1)
    throw new FormulaError("#NUM!");
  const list = sorted(numbers);
  const at = share * (list.length - 1);
  const low = Math.floor(at);
  const high = Math.min(list.length - 1, low + 1);
  return list[low]! + (at - low) * (list[high]! - list[low]!);
}

function variance(numbers: readonly number[], sample: boolean): number {
  const over = numbers.length - (sample ? 1 : 0);
  if (over < 1) throw new FormulaError("#DIV/0!");
  const mean = numbers.reduce((a, b) => a + b, 0) / numbers.length;
  return numbers.reduce((total, n) => total + (n - mean) ** 2, 0) / over;
}

/** The payment on a loan or savings plan. Money paid out is negative. */
function payment(
  rate: number,
  periods: number,
  present: number,
  future: number,
  atStart: number,
): number {
  if (periods === 0) throw new FormulaError("#NUM!");
  if (rate === 0) return -(present + future) / periods;
  const growth = (1 + rate) ** periods;
  return (
    (-rate * (present * growth + future)) /
    ((1 + rate * atStart) * (growth - 1))
  );
}

function futureValue(
  rate: number,
  periods: number,
  each: number,
  present: number,
  atStart: number,
): number {
  if (rate === 0) return -(present + each * periods);
  const growth = (1 + rate) ** periods;
  return -(
    present * growth +
    (each * (1 + rate * atStart) * (growth - 1)) / rate
  );
}

function interestPart(
  rate: number,
  period: number,
  periods: number,
  present: number,
  future: number,
  atStart: number,
): number {
  if (period < 1 || period > periods) throw new FormulaError("#NUM!");
  if (atStart && period === 1) return 0;
  const each = payment(rate, periods, present, future, atStart);
  const owed = futureValue(rate, period - 1, each, present, atStart);
  return (owed * rate) / (atStart ? 1 + rate : 1);
}

function internalRate(flows: readonly number[], guess: number): number {
  if (!flows.some((n) => n > 0) || !flows.some((n) => n < 0))
    throw new FormulaError("#NUM!");
  let rate = guess;
  for (let step = 0; step < 100; step += 1) {
    let value = 0;
    let slope = 0;
    flows.forEach((flow, index) => {
      value += flow / (1 + rate) ** index;
      slope -= (index * flow) / (1 + rate) ** (index + 1);
    });
    if (slope === 0 || !Number.isFinite(value)) break;
    const next = rate - value / slope;
    if (Math.abs(next - rate) < 1e-11) return next;
    rate = next;
  }
  throw new FormulaError("#NUM!");
}

const MAX_WORKDAY_STEPS = 40_000;

/** Monday is 0 and Sunday is 6. */
function dayOfWeek(serial: number): number {
  return (Math.floor(serial) + 5) % 7;
}

function holidayArg(
  args: readonly Expr[],
  at: number,
  ctx: EvalContext,
): ReadonlySet<number> {
  return new Set(
    args[at] && args[at].type !== "omitted"
      ? flattenNumbers([args[at]], ctx).map((n) => Math.floor(n))
      : [],
  );
}

/** Cells that meet every condition, as positions shared by all the ranges. */
function matchingPositions(
  args: readonly Expr[],
  from: number,
  ctx: EvalContext,
): { readonly cols: number; readonly hits: readonly [number, number][] } {
  if (args.length <= from || (args.length - from) % 2 !== 0)
    throw new FormulaError("#VALUE!");
  const conditions: { criteria: Scalar; range: RangeValue }[] = [];
  for (let at = from; at < args.length; at += 2) {
    conditions.push({
      criteria: scalarArg(args, at + 1, ctx),
      range: rangeArg(args, at, ctx),
    });
  }
  const { cols, rowCount } = conditions[0]!.range;
  if (
    conditions.some(
      ({ range }) => range.cols !== cols || range.rowCount !== rowCount,
    )
  )
    throw new FormulaError("#VALUE!", "ranges differ in size");
  const hits: [number, number][] = [];
  for (let row = 0; row < rowCount; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      if (
        conditions.every(({ criteria, range }) =>
          matchesCriteria(range.rows[row]![col]!, criteria),
        )
      )
        hits.push([row, col]);
    }
  }
  return { cols, hits };
}

function matchingNumbers(args: readonly Expr[], ctx: EvalContext): number[] {
  const target = rangeArg(args, 0, ctx);
  return matchingPositions(args, 1, ctx).hits.flatMap(([row, col]) => {
    const value = target.rows[row]?.[col];
    return typeof value === "number" ? [value] : [];
  });
}

/** Works out sums such as (A2:A9="Yes")*B2:B9 one cell at a time. */
function evaluateArray(expr: Expr, ctx: EvalContext): RangeValue {
  const shape = (rows: Scalar[][]): RangeValue => ({
    cols: rows[0]?.length ?? 0,
    kind: "range",
    rowCount: rows.length,
    rows,
    sheet: undefined,
    startCol: 1,
    startRow: 1,
  });
  if (expr.type === "unary") {
    const inner = evaluateArray(expr.expr, ctx);
    return shape(
      inner.rows.map((row) =>
        row.map((cell) => {
          const value = toNumber(cell);
          return expr.op === "-"
            ? -value
            : expr.op === "%"
              ? value / 100
              : value;
        }),
      ),
    );
  }
  if (expr.type === "binary") {
    const left = evaluateArray(expr.left, ctx);
    const right = evaluateArray(expr.right, ctx);
    const rowCount = Math.max(left.rowCount, right.rowCount);
    const cols = Math.max(left.cols, right.cols);
    const pick = (range: RangeValue, row: number, col: number): Scalar => {
      const value =
        range.rows[range.rowCount === 1 ? 0 : row]?.[
          range.cols === 1 ? 0 : col
        ];
      if (value === undefined) throw new FormulaError("#N/A");
      return value;
    };
    const literal = (value: Scalar): Expr =>
      typeof value === "number"
        ? { type: "number", value }
        : typeof value === "string"
          ? { type: "string", value }
          : typeof value === "boolean"
            ? { type: "boolean", value }
            : { type: "omitted" };
    return shape(
      Array.from({ length: rowCount }, (_, row) =>
        Array.from({ length: cols }, (_unused, col) =>
          requireScalar(
            evaluateExpr(
              {
                left: literal(pick(left, row, col)),
                op: expr.op,
                right: literal(pick(right, row, col)),
                type: "binary",
              },
              ctx,
            ),
          ),
        ),
      ),
    );
  }
  return toRange(evaluateExpr(expr, ctx), expr);
}

function failure(expr: Expr, ctx: EvalContext): FormulaError | undefined {
  try {
    evaluateExpr(expr, ctx);
    return undefined;
  } catch (error) {
    if (error instanceof RecursionGuardError) throw error;
    if (error instanceof FormulaError) return error;
    throw error;
  }
}

function subtotal(code: number, args: readonly Expr[], ctx: EvalContext) {
  const names: Record<number, string> = {
    1: "AVERAGE",
    2: "COUNT",
    3: "COUNTA",
    4: "MAX",
    5: "MIN",
    6: "PRODUCT",
    7: "STDEV",
    9: "SUM",
    10: "VAR",
  };
  const name = names[code > 100 ? code - 100 : code];
  if (!name) throw new FormulaError("#VALUE!");
  return evaluateExpr({ args: [...args], name, type: "call" }, ctx);
}

export function evaluateMoreFunctions(
  name: string,
  args: readonly Expr[],
  ctx: EvalContext,
): EvalValue {
  switch (name) {
    // Several conditions at once
    case "SUMIFS":
      return matchingNumbers(args, ctx).reduce((a, b) => a + b, 0);
    case "COUNTIFS":
      return matchingPositions(args, 0, ctx).hits.length;
    case "AVERAGEIFS": {
      const numbers = matchingNumbers(args, ctx);
      if (!numbers.length) throw new FormulaError("#DIV/0!");
      return numbers.reduce((a, b) => a + b, 0) / numbers.length;
    }
    case "MAXIFS": {
      const numbers = matchingNumbers(args, ctx);
      return numbers.length ? Math.max(...numbers) : 0;
    }
    case "MINIFS": {
      const numbers = matchingNumbers(args, ctx);
      return numbers.length ? Math.min(...numbers) : 0;
    }
    case "SUMPRODUCT": {
      requireArity(name, args, 1, 255);
      const arrays = args.map((arg) => evaluateArray(arg, ctx));
      const first = arrays[0]!;
      if (
        arrays.some(
          (a) => a.cols !== first.cols || a.rowCount !== first.rowCount,
        )
      )
        throw new FormulaError("#VALUE!");
      let total = 0;
      first.rows.forEach((row, r) =>
        row.forEach((_, c) => {
          total += arrays.reduce((product, array) => {
            const cell = array.rows[r]![c]!;
            return product * (typeof cell === "number" ? cell : 0);
          }, 1);
        }),
      );
      return total;
    }
    case "COUNTBLANK": {
      requireArity(name, args, 1);
      return rangeArg(args, 0, ctx)
        .rows.flat()
        .filter((cell) => cell === null || cell === "").length;
    }
    case "SUBTOTAL":
      requireArity(name, args, 2, 255);
      return subtotal(numberArg(args, 0, ctx), args.slice(1), ctx);

    // Statistics
    case "MEDIAN":
      return percentile(flattenNumbers(args, ctx), 0.5);
    case "PERCENTILE":
    case "PERCENTILE.INC":
      requireArity(name, args, 2);
      return percentile(
        flattenNumbers(args.slice(0, 1), ctx),
        numberArg(args, 1, ctx),
      );
    case "QUARTILE":
    case "QUARTILE.INC":
      requireArity(name, args, 2);
      return percentile(
        flattenNumbers(args.slice(0, 1), ctx),
        Math.trunc(numberArg(args, 1, ctx)) / 4,
      );
    case "MODE":
    case "MODE.SNGL": {
      const counts = new Map<number, number>();
      for (const n of flattenNumbers(args, ctx))
        counts.set(n, (counts.get(n) ?? 0) + 1);
      const most = Math.max(0, ...counts.values());
      if (most < 2) throw new FormulaError("#N/A");
      return [...counts].find(([, count]) => count === most)![0];
    }
    case "LARGE":
    case "SMALL": {
      requireArity(name, args, 2);
      const list = sorted(flattenNumbers(args.slice(0, 1), ctx));
      const at = Math.ceil(numberArg(args, 1, ctx));
      const value =
        at < 1
          ? undefined
          : name === "SMALL"
            ? list[at - 1]
            : list[list.length - at];
      if (value === undefined) throw new FormulaError("#NUM!");
      return value;
    }
    case "RANK":
    case "RANK.EQ":
    case "RANK.AVG": {
      requireArity(name, args, 2, 3);
      const value = roundFloat(numberArg(args, 0, ctx));
      const list = flattenNumbers([args[1]!], ctx).map(roundFloat);
      const ties = list.filter((n) => n === value).length;
      if (ties === 0) throw new FormulaError("#N/A");
      const ascending = numberArg(args, 2, ctx, 0) !== 0;
      const ahead = list.filter((n) =>
        ascending ? n < value : n > value,
      ).length;
      return ahead + 1 + (name === "RANK.AVG" ? (ties - 1) / 2 : 0);
    }
    case "STDEV":
    case "STDEV.S":
      return Math.sqrt(variance(flattenNumbers(args, ctx), true));
    case "STDEV.P":
    case "STDEVP":
      return Math.sqrt(variance(flattenNumbers(args, ctx), false));
    case "VAR":
    case "VAR.S":
      return variance(flattenNumbers(args, ctx), true);
    case "VAR.P":
    case "VARP":
      return variance(flattenNumbers(args, ctx), false);

    // Arithmetic
    case "PRODUCT": {
      const numbers = flattenNumbers(args, ctx);
      return numbers.length ? numbers.reduce((a, b) => a * b, 1) : 0;
    }
    case "PI":
      requireArity(name, args, 0);
      return Math.PI;
    case "EXP":
      requireArity(name, args, 1);
      return Math.exp(numberArg(args, 0, ctx));
    case "LN":
    case "LOG":
    case "LOG10": {
      requireArity(name, args, 1, name === "LOG" ? 2 : 1);
      const value = numberArg(args, 0, ctx);
      const base =
        name === "LN"
          ? Math.E
          : name === "LOG"
            ? numberArg(args, 1, ctx, 10)
            : 10;
      if (value <= 0 || base <= 0) throw new FormulaError("#NUM!");
      if (base === 1) throw new FormulaError("#DIV/0!");
      return base === 10 ? Math.log10(value) : Math.log(value) / Math.log(base);
    }
    case "SIGN":
      requireArity(name, args, 1);
      return Math.sign(numberArg(args, 0, ctx));
    case "TRUNC": {
      requireArity(name, args, 1, 2);
      const factor = 10 ** Math.trunc(numberArg(args, 1, ctx, 0));
      return Math.trunc(roundFloat(numberArg(args, 0, ctx) * factor)) / factor;
    }
    case "CEILING":
    case "CEILING.MATH":
    case "FLOOR":
    case "FLOOR.MATH":
    case "MROUND": {
      requireArity(name, args, name.endsWith(".MATH") ? 1 : 2, 2);
      const value = numberArg(args, 0, ctx);
      const step = Math.abs(numberArg(args, 1, ctx, 1));
      if (step === 0) return 0;
      const steps = roundFloat(value / step);
      return (
        step *
        (name === "MROUND"
          ? Math.sign(steps) * Math.round(Math.abs(steps))
          : name.startsWith("CEILING")
            ? Math.ceil(steps)
            : Math.floor(steps))
      );
    }
    case "ISEVEN":
    case "ISODD": {
      requireArity(name, args, 1);
      const even = Math.trunc(Math.abs(numberArg(args, 0, ctx))) % 2 === 0;
      return name === "ISEVEN" ? even : !even;
    }

    // Loans and investments
    case "PMT":
      requireArity(name, args, 3, 5);
      return payment(
        numberArg(args, 0, ctx),
        numberArg(args, 1, ctx),
        numberArg(args, 2, ctx),
        numberArg(args, 3, ctx, 0),
        numberArg(args, 4, ctx, 0) ? 1 : 0,
      );
    case "IPMT":
    case "PPMT": {
      requireArity(name, args, 4, 6);
      const rate = numberArg(args, 0, ctx);
      const periods = numberArg(args, 2, ctx);
      const present = numberArg(args, 3, ctx);
      const future = numberArg(args, 4, ctx, 0);
      const atStart = numberArg(args, 5, ctx, 0) ? 1 : 0;
      const interest = interestPart(
        rate,
        numberArg(args, 1, ctx),
        periods,
        present,
        future,
        atStart,
      );
      return name === "IPMT"
        ? interest
        : payment(rate, periods, present, future, atStart) - interest;
    }
    case "FV":
      requireArity(name, args, 3, 5);
      return futureValue(
        numberArg(args, 0, ctx),
        numberArg(args, 1, ctx),
        numberArg(args, 2, ctx),
        numberArg(args, 3, ctx, 0),
        numberArg(args, 4, ctx, 0) ? 1 : 0,
      );
    case "PV": {
      requireArity(name, args, 3, 5);
      const rate = numberArg(args, 0, ctx);
      const periods = numberArg(args, 1, ctx);
      const each = numberArg(args, 2, ctx);
      const future = numberArg(args, 3, ctx, 0);
      const atStart = numberArg(args, 4, ctx, 0) ? 1 : 0;
      if (rate === 0) return -(future + each * periods);
      const growth = (1 + rate) ** periods;
      return (
        -(future + (each * (1 + rate * atStart) * (growth - 1)) / rate) / growth
      );
    }
    case "NPER": {
      requireArity(name, args, 3, 5);
      const rate = numberArg(args, 0, ctx);
      const each = numberArg(args, 1, ctx);
      const present = numberArg(args, 2, ctx);
      const future = numberArg(args, 3, ctx, 0);
      const atStart = numberArg(args, 4, ctx, 0) ? 1 : 0;
      if (rate === 0) {
        if (each === 0) throw new FormulaError("#NUM!");
        return -(present + future) / each;
      }
      const due = (each * (1 + rate * atStart)) / rate;
      const ratio = (due - future) / (due + present);
      if (!(ratio > 0)) throw new FormulaError("#NUM!");
      return Math.log(ratio) / Math.log(1 + rate);
    }
    case "NPV": {
      requireArity(name, args, 2, 255);
      const rate = numberArg(args, 0, ctx);
      return flattenNumbers(args.slice(1), ctx).reduce(
        (total, flow, index) => total + flow / (1 + rate) ** (index + 1),
        0,
      );
    }
    case "IRR":
      requireArity(name, args, 1, 2);
      return internalRate(
        flattenNumbers(args.slice(0, 1), ctx),
        numberArg(args, 1, ctx, 0.1),
      );
    case "SLN": {
      requireArity(name, args, 3);
      const life = numberArg(args, 2, ctx);
      if (life === 0) throw new FormulaError("#DIV/0!");
      return (numberArg(args, 0, ctx) - numberArg(args, 1, ctx)) / life;
    }

    // Choices and checks
    case "IFS": {
      if (args.length < 2 || args.length % 2) throw new FormulaError("#VALUE!");
      for (let at = 0; at < args.length; at += 2) {
        if (toBoolean(scalarArg(args, at, ctx)))
          return evaluateExpr(args[at + 1]!, ctx);
      }
      throw new FormulaError("#N/A");
    }
    case "SWITCH": {
      requireArity(name, args, 3, 255);
      const value = scalarArg(args, 0, ctx);
      let at = 1;
      for (; at + 1 < args.length; at += 2) {
        if (exactMatch(value, scalarArg(args, at, ctx)))
          return evaluateExpr(args[at + 1]!, ctx);
      }
      if (at < args.length) return evaluateExpr(args[at]!, ctx);
      throw new FormulaError("#N/A");
    }
    case "CHOOSE": {
      requireArity(name, args, 2, 255);
      const at = Math.trunc(numberArg(args, 0, ctx));
      if (at < 1 || at >= args.length) throw new FormulaError("#VALUE!");
      return evaluateExpr(args[at]!, ctx);
    }
    case "IFNA": {
      requireArity(name, args, 2);
      return failure(args[0]!, ctx)?.code === "#N/A"
        ? evaluateExpr(args[1]!, ctx)
        : evaluateExpr(args[0]!, ctx);
    }
    case "ISERROR":
      requireArity(name, args, 1);
      return failure(args[0]!, ctx) !== undefined;
    case "ISNA":
      requireArity(name, args, 1);
      return failure(args[0]!, ctx)?.code === "#N/A";
    case "ISTEXT":
      requireArity(name, args, 1);
      return (
        failure(args[0]!, ctx) === undefined &&
        typeof evaluateExpr(args[0]!, ctx) === "string"
      );
    case "XOR":
      requireArity(name, args, 1, 255);
      return (
        args.filter((_, at) => toBoolean(scalarArg(args, at, ctx))).length %
          2 ===
        1
      );

    // Lookup and shape
    case "HLOOKUP": {
      requireArity(name, args, 3, 4);
      const wanted = scalarArg(args, 0, ctx);
      const table = rangeArg(args, 1, ctx);
      const row = Math.trunc(numberArg(args, 2, ctx));
      if (row < 1) throw new FormulaError("#VALUE!");
      if (row > table.rowCount) throw new FormulaError("#REF!");
      const near =
        !args[3] ||
        args[3].type === "omitted" ||
        toBoolean(scalarArg(args, 3, ctx));
      const top = table.rows[0]!;
      let found = -1;
      top.forEach((cell, at) => {
        if (near) {
          if (
            typeof cell === typeof wanted &&
            compareScalars(cell, wanted) <= 0
          )
            found = at;
        } else if (found < 0 && exactMatch(cell, wanted, true)) found = at;
      });
      if (found < 0) throw new FormulaError("#N/A");
      return evaluateCell(
        table.sheet,
        table.startCol + found,
        table.startRow + row - 1,
        ctx,
      );
    }
    case "ROW":
      requireArity(name, args, 1, 1);
      return rangeArg(args, 0, ctx).startRow;
    case "ROWS":
      requireArity(name, args, 1);
      return rangeArg(args, 0, ctx).rowCount;
    case "COLUMNS":
      requireArity(name, args, 1);
      return rangeArg(args, 0, ctx).cols;

    // Dates
    case "EDATE": {
      requireArity(name, args, 2);
      const from = excelSerialToDate(numberArg(args, 0, ctx));
      const months =
        from.year * 12 + from.month - 1 + Math.trunc(numberArg(args, 1, ctx));
      const year = Math.floor(months / 12);
      const month = (months % 12) + 1;
      return dateToExcelSerial(
        year,
        month,
        Math.min(from.day, daysInMonth(year, month)),
      );
    }
    case "DAYS":
      requireArity(name, args, 2);
      return (
        Math.floor(numberArg(args, 0, ctx)) -
        Math.floor(numberArg(args, 1, ctx))
      );
    case "WEEKDAY": {
      requireArity(name, args, 1, 2);
      const day = dayOfWeek(numberArg(args, 0, ctx));
      const style = Math.trunc(numberArg(args, 1, ctx, 1));
      if (style === 1) return ((day + 1) % 7) + 1;
      if (style === 2) return day + 1;
      if (style === 3) return day;
      throw new FormulaError("#NUM!");
    }
    case "NETWORKDAYS": {
      requireArity(name, args, 2, 3);
      const start = Math.floor(numberArg(args, 0, ctx));
      const end = Math.floor(numberArg(args, 1, ctx));
      if (Math.abs(end - start) > MAX_WORKDAY_STEPS)
        throw new FormulaError("#NUM!");
      const off = holidayArg(args, 2, ctx);
      let days = 0;
      for (
        let day = Math.min(start, end);
        day <= Math.max(start, end);
        day += 1
      ) {
        if (dayOfWeek(day) < 5 && !off.has(day)) days += 1;
      }
      return end < start ? -days : days;
    }
    case "WORKDAY": {
      requireArity(name, args, 2, 3);
      let day = Math.floor(numberArg(args, 0, ctx));
      const wanted = Math.trunc(numberArg(args, 1, ctx));
      const off = holidayArg(args, 2, ctx);
      const step = Math.sign(wanted);
      let left = Math.abs(wanted);
      let steps = 0;
      while (left > 0) {
        steps += 1;
        if (steps > MAX_WORKDAY_STEPS) throw new FormulaError("#NUM!");
        day += step;
        if (dayOfWeek(day) < 5 && !off.has(day)) left -= 1;
      }
      return day;
    }

    // Text
    case "TEXT":
      requireArity(name, args, 2);
      {
        const value = scalarArg(args, 0, ctx);
        const format = toText(scalarArg(args, 1, ctx));
        return typeof value === "string"
          ? value
          : formatCellNumber(toNumber(value), format).text;
      }
    case "VALUE": {
      requireArity(name, args, 1);
      const raw = scalarArg(args, 0, ctx);
      if (typeof raw === "number") return raw;
      const text = toText(raw).trim();
      const match = /^(-?)\p{Sc}?(-?[\d,]*\.?\d+)(%?)$/u.exec(text);
      const value = match ? Number(match[2]!.replace(/,/gu, "")) : Number.NaN;
      if (!Number.isFinite(value)) throw new FormulaError("#VALUE!");
      return (match![1] ? -value : value) / (match![3] ? 100 : 1);
    }
    case "TEXTJOIN": {
      requireArity(name, args, 3, 255);
      const between = toText(scalarArg(args, 0, ctx));
      const skip = toBoolean(scalarArg(args, 1, ctx));
      const parts = args.slice(2).flatMap((arg) => {
        const value = evaluateExpr(arg, ctx);
        return (isRange(value) ? value.rows.flat() : [value]).map(toText);
      });
      return parts.filter((part) => !skip || part !== "").join(between);
    }
    case "PROPER":
      requireArity(name, args, 1);
      return toText(scalarArg(args, 0, ctx))
        .toLowerCase()
        .replace(
          /(^|[^\p{L}])(\p{L})/gu,
          (_, before: string, letter: string) =>
            `${before}${letter.toUpperCase()}`,
        );
    case "SUBSTITUTE": {
      requireArity(name, args, 3, 4);
      const text = toText(scalarArg(args, 0, ctx));
      const from = toText(scalarArg(args, 1, ctx));
      const to = toText(scalarArg(args, 2, ctx));
      if (from === "") return text;
      if (!args[3] || args[3].type === "omitted")
        return text.split(from).join(to);
      const wanted = Math.trunc(numberArg(args, 3, ctx));
      if (wanted < 1) throw new FormulaError("#VALUE!");
      const parts = text.split(from);
      return parts.length <= wanted
        ? text
        : parts.slice(0, wanted).join(from) +
            to +
            parts.slice(wanted).join(from);
    }
    case "FIND":
    case "SEARCH": {
      requireArity(name, args, 2, 3);
      const fold = (text: string) =>
        name === "SEARCH" ? text.toLowerCase() : text;
      const from = Math.trunc(numberArg(args, 2, ctx, 1));
      if (from < 1) throw new FormulaError("#VALUE!");
      const at = fold(toText(scalarArg(args, 1, ctx))).indexOf(
        fold(toText(scalarArg(args, 0, ctx))),
        from - 1,
      );
      if (at < 0) throw new FormulaError("#VALUE!");
      return at + 1;
    }
    case "REPT": {
      requireArity(name, args, 2);
      const text = toText(scalarArg(args, 0, ctx));
      const times = Math.trunc(numberArg(args, 1, ctx));
      if (times < 0 || text.length * times > 32_767)
        throw new FormulaError("#VALUE!");
      return text.repeat(times);
    }
    case "EXACT":
      requireArity(name, args, 2);
      return (
        toText(scalarArg(args, 0, ctx)) === toText(scalarArg(args, 1, ctx))
      );
    default:
      throw new FormulaError("#NAME?", `unsupported function ${name}`);
  }
}
