import { evaluateMoreFunctions } from "./functions.js";
import type { CellInputV1 } from "./plan.js";

/*
 * Cell addresses, cell typing and an Excel-compatible formula evaluator used
 * to populate cached values before Excel or LibreOffice recalculates on open.
 * Covers arithmetic, comparisons, string concatenation, references/ranges,
 * logic/error handling, conditional aggregation, lookups, dates, text & math.
 */

export type CellValueV1 =
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "empty" }
  | { readonly formula: string; readonly kind: "formula" }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "text"; readonly value: string };

export type FormulaValueV1 = boolean | number | string;

const PLAIN_NUMBER = /^-?(?:\d+|\d*\.\d+)(?:[eE][-+]?\d+)?$/u;
const MAX_FORMULA_LENGTH = 8_000;
const MAX_TOKENS = 1_000;
const MAX_EVAL_DEPTH = 64;
const MAX_RANGE_CELLS = 100_000;
const MS_PER_DAY = 86_400_000;
const EXCEL_EPOCH_BEFORE_MAR_1900 = Date.UTC(1899, 11, 31);
const EXCEL_EPOCH_FROM_MAR_1900 = Date.UTC(1899, 11, 30);

export function cellValue(input: CellInputV1): CellValueV1 {
  if (input === null || input === "") return { kind: "empty" };
  if (typeof input === "boolean") return { kind: "boolean", value: input };
  if (typeof input === "number") return { kind: "number", value: input };
  const trimmed = input.trim();
  if (trimmed.startsWith("=") && trimmed.length > 1)
    return { formula: trimmed.slice(1), kind: "formula" };
  if (PLAIN_NUMBER.test(trimmed))
    return { kind: "number", value: Number(trimmed) };
  return { kind: "text", value: input };
}

export function columnName(index: number): string {
  let name = "";
  for (let value = index; value > 0; value = Math.floor((value - 1) / 26)) {
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  }
  return name;
}

export function columnIndex(name: string): number {
  let index = 0;
  for (const letter of name.toUpperCase())
    index = index * 26 + (letter.charCodeAt(0) - 64);
  return index;
}

export function parseCellRef(
  ref: string,
): { readonly column: number; readonly row: number } | undefined {
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/u.exec(ref.trim());
  if (!match) return undefined;
  const column = columnIndex(match[1]!);
  const row = Number(match[2]);
  return column <= 16_384 && row <= 1_048_576 ? { column, row } : undefined;
}

export function cellRef(column: number, row: number): string {
  return `${columnName(column)}${row}`;
}

/** Reads another cell's current value, by sheet (undefined = this sheet). */
export type CellLookup = (
  sheet: string | undefined,
  column: number,
  row: number,
) => CellValueV1;

export interface PopulatedCellCoord {
  readonly column: number;
  readonly row: number;
}

/** Optional sparse cell index for scanning large sheet ranges (e.g. to row 1,048,576) without allocating millions of empty cells. */
export type SheetCellIndex = (
  sheet: string | undefined,
  minCol: number,
  minRow: number,
  maxCol: number,
  maxRow: number,
) => readonly PopulatedCellCoord[];

export type Scalar = boolean | number | string | null;

export interface RangeValue {
  readonly cols: number;
  readonly kind: "range";
  readonly rowCount: number;
  readonly rows: readonly (readonly Scalar[])[];
  readonly sheet: string | undefined;
  readonly startCol: number;
  readonly startRow: number;
}

export type EvalValue = RangeValue | Scalar;

export class FormulaError extends Error {
  public constructor(
    public readonly code:
      "#DIV/0!" | "#ERROR!" | "#N/A" | "#NAME?" | "#NUM!" | "#REF!" | "#VALUE!",
    message?: string,
  ) {
    super(message ?? code);
    this.name = "FormulaError";
  }
}

export class RecursionGuardError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "RecursionGuardError";
  }
}

type Token =
  | { readonly type: "number"; readonly value: number }
  | { readonly type: "string"; readonly value: string }
  | {
      /** As written, with the $ signs that hold it still when copied. */
      readonly anchored: string;
      readonly type: "ref";
      readonly sheet?: string;
      readonly value: string;
    }
  | { readonly type: "name"; readonly value: string }
  | { readonly type: "op"; readonly value: string };

export type Expr =
  | { readonly type: "number"; readonly value: number }
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "boolean"; readonly value: boolean }
  | { readonly type: "omitted" }
  | {
      readonly anchored?: string;
      readonly sheet?: string;
      readonly type: "ref";
      readonly value: string;
    }
  | {
      readonly expr: Expr;
      readonly op: "+" | "-" | "%";
      readonly type: "unary";
    }
  | {
      readonly left: Expr;
      readonly op:
        | "&"
        | "*"
        | "+"
        | "-"
        | "/"
        | "<"
        | "<="
        | "<>"
        | "="
        | ">"
        | ">="
        | "^";
      readonly right: Expr;
      readonly type: "binary";
    }
  | {
      readonly args: readonly Expr[];
      readonly name: string;
      readonly type: "call";
    };

/** Reads a formula once, so it can be worked out for many cells. */
export function parseFormula(formula: string): Expr | undefined {
  if (formula.length > MAX_FORMULA_LENGTH) return undefined;
  try {
    return new AstParser(tokenize(formula)).parse();
  } catch {
    return undefined;
  }
}

/** The same formula as Excel would copy it to another cell. */
export function shiftFormula(expr: Expr, columns: number, rows: number): Expr {
  const shift = (one: Expr) => shiftFormula(one, columns, rows);
  switch (expr.type) {
    case "ref":
      return {
        ...expr,
        value: (expr.anchored ?? expr.value).replace(
          /(\$?)([A-Za-z]{1,3})(\$?)(\d+)/gu,
          (
            _match: string,
            fixedColumn: string,
            column: string,
            fixedRow: string,
            row: string,
          ) => {
            const across = fixedColumn
              ? column
              : columnName(columnIndex(column) + columns);
            const down = fixedRow ? row : String(Number(row) + rows);
            return `${across}${down}`;
          },
        ),
      };
    case "unary":
      return { ...expr, expr: shift(expr.expr) };
    case "binary":
      return { ...expr, left: shift(expr.left), right: shift(expr.right) };
    case "call":
      return { ...expr, args: expr.args.map(shift) };
    default:
      return expr;
  }
}

/**
 * Evaluates an Excel formula to a scalar cached value (number, string, or
 * boolean), or undefined when it cannot be resolved cleanly (error, cycle,
 * unsupported function, or range result).
 */
export function evaluateFormula(
  formula: string,
  lookup: CellLookup,
  visiting = new Set<string>(),
  depth = 0,
  currentSheet?: string,
  listPopulatedCells?: SheetCellIndex,
): FormulaValueV1 | undefined {
  if (formula.length > MAX_FORMULA_LENGTH || depth > MAX_EVAL_DEPTH)
    return undefined;
  try {
    const tokens = tokenize(formula);
    const parser = new AstParser(tokens);
    const ast = parser.parse();
    const context: EvalContext = {
      ...(currentSheet !== undefined ? { currentSheet } : {}),
      depth,
      ...(listPopulatedCells !== undefined ? { listPopulatedCells } : {}),
      lookup,
      visiting,
    };
    const result = evaluateExpr(ast, context);
    if (isRange(result)) return undefined;
    if (result === null) return 0;
    if (typeof result === "number") {
      if (!Number.isFinite(result)) return undefined;
      const cleaned = roundFloat(result);
      return cleaned === 0 ? 0 : cleaned;
    }
    return result;
  } catch {
    return undefined;
  }
}

export function roundFloat(value: number): number {
  return Math.round(value * 1e10) / 1e10;
}

function tokenize(formula: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  const length = formula.length;

  while (index < length) {
    // Skip whitespace
    while (index < length && /\s/u.test(formula[index]!)) index++;
    if (index >= length) break;
    if (tokens.length >= MAX_TOKENS)
      throw new FormulaError("#ERROR!", "too many tokens");

    const ch = formula[index]!;

    // String literal "..." with "" escape
    if (ch === '"') {
      let value = "";
      index++;
      let closed = false;
      while (index < length) {
        if (formula[index] === '"') {
          if (formula[index + 1] === '"') {
            value += '"';
            index += 2;
          } else {
            index++;
            closed = true;
            break;
          }
        } else {
          value += formula[index]!;
          index++;
        }
      }
      if (!closed) throw new FormulaError("#VALUE!", "unterminated string");
      tokens.push({ type: "string", value });
      continue;
    }

    // Multi-character operators
    const two = formula.slice(index, index + 2);
    if (two === "<=" || two === ">=" || two === "<>") {
      tokens.push({ type: "op", value: two });
      index += 2;
      continue;
    }

    // Single-character operators
    if ("+-*/^(),%=<>&".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      index++;
      continue;
    }

    // Number literal
    const numberMatch = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?/u.exec(
      formula.slice(index),
    );
    if (numberMatch) {
      const value = Number(numberMatch[0]);
      if (!Number.isFinite(value)) throw new FormulaError("#NUM!");
      tokens.push({ type: "number", value });
      index += numberMatch[0].length;
      continue;
    }

    // Sheet-qualified or unqualified cell/range reference
    const refMatch =
      /^(?:('(?:[^']|'')+'|[A-Za-z_][A-Za-z0-9_ .]*?)!)?(\$?[A-Za-z]{1,3}\$?[1-9]\d*(?::\$?[A-Za-z]{1,3}\$?[1-9]\d*)?)(?![A-Za-z0-9_(])/u.exec(
        formula.slice(index),
      );
    if (refMatch) {
      const rawSheet = refMatch[1];
      const sheet =
        rawSheet === undefined
          ? undefined
          : rawSheet.startsWith("'")
            ? rawSheet.slice(1, -1).replace(/''/gu, "'")
            : rawSheet;
      tokens.push({
        anchored: refMatch[2]!,
        type: "ref",
        value: refMatch[2]!.replace(/\$/gu, ""),
        ...(sheet !== undefined ? { sheet } : {}),
      });
      index += refMatch[0].length;
      continue;
    }

    // Function name or boolean keyword
    const nameMatch = /^[A-Za-z_][A-Za-z0-9_.]*/u.exec(formula.slice(index));
    if (nameMatch) {
      // Excel stores newer functions with a prefix people never type.
      tokens.push({
        type: "name",
        value: nameMatch[0].toUpperCase().replace(/^(?:_XLFN\.|_XLWS\.)+/u, ""),
      });
      index += nameMatch[0].length;
      continue;
    }

    throw new FormulaError("#ERROR!", `unexpected character "${ch}"`);
  }

  return tokens;
}

class AstParser {
  #position = 0;

  public constructor(private readonly tokens: readonly Token[]) {}

  parse(): Expr {
    if (this.tokens.length === 0) throw new FormulaError("#VALUE!");
    const expr = this.#comparison();
    if (this.#position < this.tokens.length)
      throw new FormulaError("#VALUE!", "unexpected trailing token");
    return expr;
  }

  #comparison(): Expr {
    let left = this.#concat();
    for (;;) {
      const op = this.#peekOp("=", "<>", "<", "<=", ">", ">=");
      if (!op) return left;
      this.#position++;
      left = {
        left,
        op: op as "=" | "<>" | "<" | "<=" | ">" | ">=",
        right: this.#concat(),
        type: "binary",
      };
    }
  }

  #concat(): Expr {
    let left = this.#additive();
    for (;;) {
      if (!this.#peekOp("&")) return left;
      this.#position++;
      left = { left, op: "&", right: this.#additive(), type: "binary" };
    }
  }

  #additive(): Expr {
    let left = this.#multiplicative();
    for (;;) {
      const op = this.#peekOp("+", "-");
      if (!op) return left;
      this.#position++;
      left = {
        left,
        op: op as "+" | "-",
        right: this.#multiplicative(),
        type: "binary",
      };
    }
  }

  #multiplicative(): Expr {
    let left = this.#power();
    for (;;) {
      const op = this.#peekOp("*", "/");
      if (!op) return left;
      this.#position++;
      left = {
        left,
        op: op as "*" | "/",
        right: this.#power(),
        type: "binary",
      };
    }
  }

  #power(): Expr {
    const base = this.#unary();
    if (this.#peekOp("^")) {
      this.#position++;
      return { left: base, op: "^", right: this.#power(), type: "binary" };
    }
    return base;
  }

  #unary(): Expr {
    const op = this.#peekOp("+", "-");
    if (op) {
      this.#position++;
      return { expr: this.#unary(), op: op as "+" | "-", type: "unary" };
    }
    let expr = this.#primary();
    while (this.#peekOp("%")) {
      this.#position++;
      expr = { expr, op: "%", type: "unary" };
    }
    return expr;
  }

  #primary(): Expr {
    const token = this.tokens[this.#position++];
    if (!token) throw new FormulaError("#VALUE!", "unexpected end");
    if (token.type === "number") return { type: "number", value: token.value };
    if (token.type === "string") return { type: "string", value: token.value };
    if (token.type === "ref")
      return {
        anchored: token.anchored,
        type: "ref",
        value: token.value,
        ...(token.sheet !== undefined ? { sheet: token.sheet } : {}),
      };
    if (token.type === "op" && token.value === "(") {
      const expr = this.#comparison();
      this.#expect(")");
      return expr;
    }
    if (token.type === "name") {
      if (this.#peekOp("(")) {
        this.#position++;
        const args: Expr[] = [];
        if (!this.#peekOp(")")) {
          for (;;) {
            if (this.#peekOp(",", ")")) {
              args.push({ type: "omitted" });
            } else {
              args.push(this.#comparison());
            }
            if (!this.#peekOp(",")) break;
            this.#position++;
          }
        }
        this.#expect(")");
        return { args, name: token.value, type: "call" };
      }
      if (token.value === "TRUE") return { type: "boolean", value: true };
      if (token.value === "FALSE") return { type: "boolean", value: false };
      throw new FormulaError("#NAME?", `unknown name ${token.value}`);
    }
    throw new FormulaError("#VALUE!", "unexpected token");
  }

  #peekOp(...ops: string[]): string | undefined {
    const token = this.tokens[this.#position];
    return token?.type === "op" && ops.includes(token.value)
      ? token.value
      : undefined;
  }

  #expect(op: string): void {
    if (!this.#peekOp(op)) throw new FormulaError("#VALUE!", `expected ${op}`);
    this.#position++;
  }
}

export interface EvalContext {
  /**
   * The sheet whose cell is being evaluated. Unqualified references inside a
   * formula resolve against it, so a formula on another sheet reached through
   * a cross-sheet reference reads its own sheet, not the caller's.
   */
  readonly currentSheet?: string;
  readonly depth: number;
  readonly listPopulatedCells?: SheetCellIndex;
  readonly lookup: CellLookup;
  readonly visiting: Set<string>;
}

export function isRange(value: EvalValue): value is RangeValue {
  return typeof value === "object" && value !== null && value.kind === "range";
}

export function evaluateExpr(expr: Expr, ctx: EvalContext): EvalValue {
  if (ctx.depth > MAX_EVAL_DEPTH)
    throw new RecursionGuardError("formula depth limit exceeded");
  switch (expr.type) {
    case "number":
      return expr.value;
    case "string":
      return expr.value;
    case "boolean":
      return expr.value;
    case "omitted":
      return null;
    case "ref":
      return evaluateReference(expr.value, expr.sheet, ctx);
    case "unary": {
      const value = toNumber(requireScalar(evaluateExpr(expr.expr, ctx)));
      if (expr.op === "+") return value;
      if (expr.op === "-") return -value;
      return value / 100;
    }
    case "binary":
      return evaluateBinary(expr.op, expr.left, expr.right, ctx);
    case "call":
      return evaluateCall(expr.name, expr.args, ctx);
  }
}

export function evaluateCell(
  sheet: string | undefined,
  column: number,
  row: number,
  ctx: EvalContext,
): Scalar {
  // A reference without a sheet means the sheet of the formula being worked out.
  const targetSheet = sheet ?? ctx.currentSheet;
  const key = `${targetSheet?.toLowerCase() ?? ""}!${column}:${row}`;
  if (ctx.visiting.has(key))
    throw new RecursionGuardError("circular reference");
  const cell = ctx.lookup(targetSheet, column, row);
  switch (cell.kind) {
    case "empty":
      return null;
    case "number":
      return cell.value;
    case "text":
      return cell.value;
    case "boolean":
      return cell.value;
    case "formula": {
      if (ctx.depth + 1 > MAX_EVAL_DEPTH)
        throw new RecursionGuardError("formula depth limit exceeded");
      ctx.visiting.add(key);
      try {
        const tokens = tokenize(cell.formula);
        const parser = new AstParser(tokens);
        const ast = parser.parse();
        const result = evaluateExpr(ast, {
          ...(targetSheet !== undefined ? { currentSheet: targetSheet } : {}),
          depth: ctx.depth + 1,
          ...(ctx.listPopulatedCells !== undefined
            ? { listPopulatedCells: ctx.listPopulatedCells }
            : {}),
          lookup: ctx.lookup,
          visiting: ctx.visiting,
        });
        if (isRange(result)) throw new FormulaError("#VALUE!");
        if (typeof result === "number" && !Number.isFinite(result))
          throw new FormulaError("#NUM!");
        return result;
      } finally {
        ctx.visiting.delete(key);
      }
    }
  }
}

function evaluateReference(
  ref: string,
  sheet: string | undefined,
  ctx: EvalContext,
): EvalValue {
  const [start, end] = ref.split(":");
  const from = parseCellRef(start!);
  const to = end ? parseCellRef(end) : from;
  if (!from || !to) throw new FormulaError("#REF!", "bad reference");
  const minRow = Math.min(from.row, to.row);
  const maxRow = Math.max(from.row, to.row);
  const minCol = Math.min(from.column, to.column);
  const maxCol = Math.max(from.column, to.column);

  if (!end) return evaluateCell(sheet, minCol, minRow, ctx);

  const rowCount = maxRow - minRow + 1;
  const cols = maxCol - minCol + 1;
  if (rowCount * cols > MAX_RANGE_CELLS)
    throw new FormulaError("#REF!", "range too large");

  const rows: Scalar[][] = [];
  for (let row = minRow; row <= maxRow; row++) {
    const rowValues: Scalar[] = [];
    for (let col = minCol; col <= maxCol; col++) {
      rowValues.push(evaluateCell(sheet, col, row, ctx));
    }
    rows.push(rowValues);
  }
  return {
    cols,
    kind: "range",
    rowCount,
    rows,
    sheet: sheet ?? ctx.currentSheet,
    startCol: minCol,
    startRow: minRow,
  };
}

function evaluateBinary(
  op: "&" | "*" | "+" | "-" | "/" | "<" | "<=" | "<>" | "=" | ">" | ">=" | "^",
  leftExpr: Expr,
  rightExpr: Expr,
  ctx: EvalContext,
): Scalar {
  const left = requireScalar(evaluateExpr(leftExpr, ctx));
  const right = requireScalar(evaluateExpr(rightExpr, ctx));

  if (op === "&") return `${toText(left)}${toText(right)}`;
  if (
    op === "=" ||
    op === "<>" ||
    op === "<" ||
    op === "<=" ||
    op === ">" ||
    op === ">="
  ) {
    const cmp = compareScalars(left, right);
    switch (op) {
      case "=":
        return cmp === 0;
      case "<>":
        return cmp !== 0;
      case "<":
        return cmp < 0;
      case "<=":
        return cmp <= 0;
      case ">":
        return cmp > 0;
      case ">=":
        return cmp >= 0;
    }
  }

  const a = toNumber(left);
  const b = toNumber(right);
  let result: number;
  switch (op) {
    case "+":
      result = a + b;
      break;
    case "-":
      result = a - b;
      break;
    case "*":
      result = a * b;
      break;
    case "/":
      if (b === 0) throw new FormulaError("#DIV/0!");
      result = a / b;
      break;
    case "^":
      result = a ** b;
      break;
  }
  if (!Number.isFinite(result)) throw new FormulaError("#NUM!");
  return result;
}

export function requireScalar(value: EvalValue): Scalar {
  if (isRange(value)) throw new FormulaError("#VALUE!", "range used as scalar");
  return value;
}

export function toNumber(value: Scalar): number {
  if (typeof value === "number") return value;
  if (value === null) return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  const trimmed = value.trim();
  if (trimmed !== "" && PLAIN_NUMBER.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new FormulaError("#VALUE!", "text in arithmetic");
}

export function toBoolean(value: Scalar): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (value === null) return false;
  const upper = value.trim().toUpperCase();
  if (upper === "TRUE") return true;
  if (upper === "FALSE") return false;
  throw new FormulaError("#VALUE!", "invalid boolean");
}

export function toText(value: Scalar): string {
  if (value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return String(roundFloat(value));
}

/** Excel comparison semantics: null coerces to peer type; strings case-insensitive. */
export function compareScalars(left: Scalar, right: Scalar): number {
  let a: Scalar = left;
  let b: Scalar = right;
  if (a === null && b === null) return 0;
  if (a === null) {
    if (typeof b === "number") a = 0;
    else if (typeof b === "string") a = "";
    else a = false;
  } else if (b === null) {
    if (typeof a === "number") b = 0;
    else if (typeof a === "string") b = "";
    else b = false;
  }
  if (typeof a === typeof b) {
    if (typeof a === "number") {
      const diff = roundFloat(a - (b as number));
      return diff < 0 ? -1 : diff > 0 ? 1 : 0;
    }
    if (typeof a === "string") {
      const sa = a.toLowerCase();
      const sb = (b as string).toLowerCase();
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    }
    return a === b ? 0 : a ? 1 : -1;
  }
  // Excel cross-type ordering: number < text < boolean
  const rank = (v: Scalar) =>
    typeof v === "number" ? 0 : typeof v === "string" ? 1 : 2;
  return rank(a) - rank(b);
}

export function toRange(value: EvalValue, refExpr?: Expr): RangeValue {
  if (isRange(value)) return value;
  let sheet: string | undefined;
  let startCol = 1;
  let startRow = 1;
  if (refExpr?.type === "ref") {
    sheet = refExpr.sheet;
    const parsed = parseCellRef(refExpr.value.split(":")[0]!);
    if (parsed) {
      startCol = parsed.column;
      startRow = parsed.row;
    }
  }
  return {
    cols: 1,
    kind: "range",
    rowCount: 1,
    rows: [[value]],
    sheet,
    startCol,
    startRow,
  };
}

export function flattenNumbers(
  args: readonly Expr[],
  ctx: EvalContext,
): readonly number[] {
  const numbers: number[] = [];
  for (const arg of args) {
    const val = evaluateExpr(arg, ctx);
    if (isRange(val)) {
      for (const row of val.rows) {
        for (const cell of row) {
          if (typeof cell === "number" && Number.isFinite(cell))
            numbers.push(cell);
        }
      }
    } else if (val !== null) {
      numbers.push(toNumber(val));
    }
  }
  return numbers;
}

function collectBooleans(
  args: readonly Expr[],
  ctx: EvalContext,
): readonly boolean[] {
  const result: boolean[] = [];
  for (const arg of args) {
    const val = evaluateExpr(arg, ctx);
    if (isRange(val)) {
      for (const row of val.rows) {
        for (const cell of row) {
          if (typeof cell === "boolean") result.push(cell);
          else if (typeof cell === "number") result.push(cell !== 0);
        }
      }
    } else if (val !== null) {
      result.push(toBoolean(val));
    }
  }
  return result;
}

function wildcardToRegex(pattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "~" && i + 1 < pattern.length) {
      regex += escapeRegexChar(pattern[++i]!);
    } else if (ch === "*") {
      regex += ".*";
    } else if (ch === "?") {
      regex += ".";
    } else {
      regex += escapeRegexChar(ch);
    }
  }
  regex += "$";
  return new RegExp(regex, "iu");
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hasWildcard(pattern: string): boolean {
  return /[*?]/u.test(pattern);
}

export function matchesCriteria(cell: Scalar, criteria: Scalar): boolean {
  if (criteria === null) return cell === null || cell === "";
  if (typeof criteria === "boolean") return cell === criteria;
  if (typeof criteria === "number") {
    return typeof cell === "number" && roundFloat(cell - criteria) === 0;
  }
  const opMatch = /^(>=|<=|<>|>|<|=)(.*)$/su.exec(criteria);
  if (opMatch) {
    const op = opMatch[1]!;
    const raw = opMatch[2]!;
    if (raw === "") {
      const empty = cell === null || cell === "";
      if (op === "=") return empty;
      if (op === "<>") return !empty;
      return false;
    }
    const trimmed = raw.trim();
    if (PLAIN_NUMBER.test(trimmed)) {
      const target = Number(trimmed);
      if (typeof cell !== "number") return op === "<>";
      const diff = roundFloat(cell - target);
      if (op === "=") return diff === 0;
      if (op === "<>") return diff !== 0;
      if (op === ">") return diff > 0;
      if (op === ">=") return diff >= 0;
      if (op === "<") return diff < 0;
      return diff <= 0;
    }
    const cellText =
      typeof cell === "string" ? cell : cell === null ? "" : null;
    if (op === "=" || op === "<>") {
      const matched =
        cellText !== null &&
        (hasWildcard(raw)
          ? wildcardToRegex(raw).test(cellText)
          : cellText.toLowerCase() === raw.toLowerCase());
      return op === "=" ? matched : !matched;
    }
    if (cellText === null) return false;
    const cmp = compareScalars(cellText, raw);
    if (op === ">") return cmp > 0;
    if (op === ">=") return cmp >= 0;
    if (op === "<") return cmp < 0;
    return cmp <= 0;
  }

  // Plain string criteria
  const trimmed = criteria.trim();
  if (PLAIN_NUMBER.test(trimmed)) {
    const target = Number(trimmed);
    if (typeof cell === "number") return roundFloat(cell - target) === 0;
  }
  if (typeof cell !== "string") return false;
  return hasWildcard(criteria)
    ? wildcardToRegex(criteria).test(cell)
    : cell.toLowerCase() === criteria.toLowerCase();
}

export function exactMatch(
  cell: Scalar,
  lookup: Scalar,
  allowWildcard = false,
): boolean {
  if (
    allowWildcard &&
    typeof lookup === "string" &&
    typeof cell === "string" &&
    hasWildcard(lookup)
  ) {
    return wildcardToRegex(lookup).test(cell);
  }
  if (cell === null && lookup === null) return true;
  if (cell === null || lookup === null) return false;
  if (typeof cell !== typeof lookup) return false;
  if (typeof cell === "number")
    return roundFloat(cell - (lookup as number)) === 0;
  if (typeof cell === "string")
    return cell.toLowerCase() === (lookup as string).toLowerCase();
  return cell === lookup;
}

/** Converts (year, month 1..12, day 1..31) to an Excel 1900 serial number. */
export function dateToExcelSerial(
  year: number,
  month: number,
  day: number,
): number {
  let y = Math.trunc(year);
  if (y >= 0 && y < 1900) y += 1900;
  if (y < 1900 || y >= 10_000) throw new FormulaError("#NUM!");
  const utc = Date.UTC(y, Math.trunc(month) - 1, Math.trunc(day));
  const jan1_1900 = Date.UTC(1900, 0, 1);
  const mar1_1900 = Date.UTC(1900, 2, 1);
  if (utc < jan1_1900) throw new FormulaError("#NUM!");
  if (utc < mar1_1900) {
    return Math.floor((utc - EXCEL_EPOCH_BEFORE_MAR_1900) / MS_PER_DAY);
  }
  return Math.floor((utc - EXCEL_EPOCH_FROM_MAR_1900) / MS_PER_DAY);
}

/** Converts an Excel 1900 serial number to { year, month (1..12), day (1..31) }. */
export function excelSerialToDate(serial: number): {
  readonly day: number;
  readonly month: number;
  readonly year: number;
} {
  const whole = Math.floor(serial);
  if (!Number.isFinite(whole) || whole < 0) throw new FormulaError("#NUM!");
  if (whole === 0) return { day: 0, month: 1, year: 1900 };
  if (whole === 60) return { day: 29, month: 2, year: 1900 };
  const ms =
    whole < 60
      ? EXCEL_EPOCH_BEFORE_MAR_1900 + whole * MS_PER_DAY
      : EXCEL_EPOCH_FROM_MAR_1900 + whole * MS_PER_DAY;
  const dt = new Date(ms);
  return {
    day: dt.getUTCDate(),
    month: dt.getUTCMonth() + 1,
    year: dt.getUTCFullYear(),
  };
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function requireArity(
  name: string,
  args: readonly Expr[],
  min: number,
  max = min,
): void {
  if (args.length < min || args.length > max)
    throw new FormulaError("#VALUE!", `${name} argument count`);
}

function evaluateCall(
  name: string,
  args: readonly Expr[],
  ctx: EvalContext,
): EvalValue {
  switch (name) {
    // -----------------------------------------------------------------------
    // Logic & error handling
    case "TRUE":
      requireArity(name, args, 0, 0);
      return true;
    case "FALSE":
      requireArity(name, args, 0, 0);
      return false;
    case "IF": {
      requireArity(name, args, 2, 3);
      const cond = toBoolean(requireScalar(evaluateExpr(args[0]!, ctx)));
      if (cond) return evaluateExpr(args[1]!, ctx);
      return args[2] && args[2].type !== "omitted"
        ? evaluateExpr(args[2], ctx)
        : false;
    }
    case "IFERROR": {
      requireArity(name, args, 2, 2);
      try {
        return evaluateExpr(args[0]!, ctx);
      } catch (error) {
        if (error instanceof RecursionGuardError) throw error;
        return evaluateExpr(args[1]!, ctx);
      }
    }
    case "AND": {
      requireArity(name, args, 1, 255);
      const values = collectBooleans(args, ctx);
      if (values.length === 0) throw new FormulaError("#VALUE!");
      return values.every(Boolean);
    }
    case "OR": {
      requireArity(name, args, 1, 255);
      const values = collectBooleans(args, ctx);
      if (values.length === 0) throw new FormulaError("#VALUE!");
      return values.some(Boolean);
    }
    case "NOT": {
      requireArity(name, args, 1, 1);
      return !toBoolean(requireScalar(evaluateExpr(args[0]!, ctx)));
    }
    case "ISBLANK": {
      requireArity(name, args, 1, 1);
      const val = evaluateExpr(args[0]!, ctx);
      return !isRange(val) && val === null;
    }
    case "ISNUMBER": {
      requireArity(name, args, 1, 1);
      try {
        const val = evaluateExpr(args[0]!, ctx);
        return !isRange(val) && typeof val === "number" && Number.isFinite(val);
      } catch (error) {
        if (error instanceof RecursionGuardError) throw error;
        return false;
      }
    }

    // -----------------------------------------------------------------------
    // Aggregation & math
    case "SUM": {
      const nums = flattenNumbers(args, ctx);
      return nums.reduce((total, value) => total + value, 0);
    }
    case "AVERAGE": {
      const nums = flattenNumbers(args, ctx);
      if (nums.length === 0) throw new FormulaError("#DIV/0!");
      return nums.reduce((total, value) => total + value, 0) / nums.length;
    }
    case "MIN": {
      const nums = flattenNumbers(args, ctx);
      return nums.length ? Math.min(...nums) : 0;
    }
    case "MAX": {
      const nums = flattenNumbers(args, ctx);
      return nums.length ? Math.max(...nums) : 0;
    }
    case "COUNT": {
      return flattenNumbers(args, ctx).length;
    }
    case "COUNTA": {
      requireArity(name, args, 1, 255);
      let count = 0;
      for (const arg of args) {
        if (
          arg.type === "ref" &&
          arg.value.includes(":") &&
          ctx.listPopulatedCells !== undefined
        ) {
          const [start, end] = arg.value.split(":");
          const from = parseCellRef(start!);
          const to = end ? parseCellRef(end) : from;
          if (!from || !to) throw new FormulaError("#REF!", "bad reference");
          const minRow = Math.min(from.row, to.row);
          const maxRow = Math.max(from.row, to.row);
          const minCol = Math.min(from.column, to.column);
          const maxCol = Math.max(from.column, to.column);
          const populated = ctx.listPopulatedCells(
            arg.sheet ?? ctx.currentSheet,
            minCol,
            minRow,
            maxCol,
            maxRow,
          );
          for (const coord of populated) {
            const cell = evaluateCell(arg.sheet, coord.column, coord.row, ctx);
            if (cell !== null) count++;
          }
          continue;
        }
        const val = evaluateExpr(arg, ctx);
        if (isRange(val)) {
          for (const row of val.rows) {
            for (const cell of row) {
              if (cell !== null) count++;
            }
          }
        } else if (val !== null) {
          count++;
        }
      }
      return count;
    }
    case "ABS": {
      requireArity(name, args, 1, 1);
      return Math.abs(toNumber(requireScalar(evaluateExpr(args[0]!, ctx))));
    }
    case "ROUND": {
      requireArity(name, args, 1, 2);
      const value = toNumber(requireScalar(evaluateExpr(args[0]!, ctx)));
      const digits =
        args[1] && args[1].type !== "omitted"
          ? Math.trunc(toNumber(requireScalar(evaluateExpr(args[1], ctx))))
          : 0;
      const factor = 10 ** digits;
      if (value === 0) return 0;
      return (
        (Math.sign(value) * Math.round(roundFloat(Math.abs(value) * factor))) /
        factor
      );
    }
    case "ROUNDUP": {
      requireArity(name, args, 2, 2);
      const value = toNumber(requireScalar(evaluateExpr(args[0]!, ctx)));
      const digits = Math.trunc(
        toNumber(requireScalar(evaluateExpr(args[1]!, ctx))),
      );
      const factor = 10 ** digits;
      if (value === 0) return 0;
      return (
        (Math.sign(value) * Math.ceil(roundFloat(Math.abs(value) * factor))) /
        factor
      );
    }
    case "ROUNDDOWN": {
      requireArity(name, args, 2, 2);
      const value = toNumber(requireScalar(evaluateExpr(args[0]!, ctx)));
      const digits = Math.trunc(
        toNumber(requireScalar(evaluateExpr(args[1]!, ctx))),
      );
      const factor = 10 ** digits;
      if (value === 0) return 0;
      return (
        (Math.sign(value) * Math.floor(roundFloat(Math.abs(value) * factor))) /
        factor
      );
    }
    case "INT": {
      requireArity(name, args, 1, 1);
      return Math.floor(toNumber(requireScalar(evaluateExpr(args[0]!, ctx))));
    }
    case "MOD": {
      requireArity(name, args, 2, 2);
      const n = toNumber(requireScalar(evaluateExpr(args[0]!, ctx)));
      const d = toNumber(requireScalar(evaluateExpr(args[1]!, ctx)));
      if (d === 0) throw new FormulaError("#DIV/0!");
      return n - d * Math.floor(n / d);
    }
    case "POWER": {
      requireArity(name, args, 2, 2);
      const base = toNumber(requireScalar(evaluateExpr(args[0]!, ctx)));
      const exp = toNumber(requireScalar(evaluateExpr(args[1]!, ctx)));
      const res = base ** exp;
      if (!Number.isFinite(res)) throw new FormulaError("#NUM!");
      return res;
    }
    case "SQRT": {
      requireArity(name, args, 1, 1);
      const n = toNumber(requireScalar(evaluateExpr(args[0]!, ctx)));
      if (n < 0) throw new FormulaError("#NUM!");
      return Math.sqrt(n);
    }

    // -----------------------------------------------------------------------
    // Conditional aggregation
    case "COUNTIF": {
      requireArity(name, args, 2, 2);
      const range = toRange(evaluateExpr(args[0]!, ctx), args[0]);
      const criteria = requireScalar(evaluateExpr(args[1]!, ctx));
      let count = 0;
      for (const row of range.rows) {
        for (const cell of row) {
          if (matchesCriteria(cell, criteria)) count++;
        }
      }
      return count;
    }
    case "SUMIF":
    case "AVERAGEIF": {
      requireArity(name, args, 2, 3);
      const range = toRange(evaluateExpr(args[0]!, ctx), args[0]);
      const criteria = requireScalar(evaluateExpr(args[1]!, ctx));
      const hasTarget = args[2] !== undefined && args[2].type !== "omitted";
      const targetRange = hasTarget
        ? toRange(evaluateExpr(args[2]!, ctx), args[2])
        : range;
      const targetAnchorOnly =
        hasTarget &&
        args[2]!.type === "ref" &&
        !args[2]!.value.includes(":") &&
        (range.rowCount > 1 || range.cols > 1);
      let sum = 0;
      let count = 0;
      for (let r = 0; r < range.rowCount; r++) {
        for (let c = 0; c < range.cols; c++) {
          if (!matchesCriteria(range.rows[r]![c]!, criteria)) continue;
          const targetCell = targetAnchorOnly
            ? evaluateCell(
                targetRange.sheet,
                targetRange.startCol + c,
                targetRange.startRow + r,
                ctx,
              )
            : (targetRange.rows[r]?.[c] ?? null);
          if (typeof targetCell === "number" && Number.isFinite(targetCell)) {
            sum += targetCell;
            count++;
          }
        }
      }
      if (name === "SUMIF") return sum;
      if (count === 0) throw new FormulaError("#DIV/0!");
      return sum / count;
    }

    // -----------------------------------------------------------------------
    // Lookups
    case "VLOOKUP": {
      requireArity(name, args, 3, 4);
      const lookupValue = requireScalar(evaluateExpr(args[0]!, ctx));
      const table = toRange(evaluateExpr(args[1]!, ctx), args[1]);
      const colIndex = Math.trunc(
        toNumber(requireScalar(evaluateExpr(args[2]!, ctx))),
      );
      if (colIndex < 1) throw new FormulaError("#VALUE!");
      if (colIndex > table.cols) throw new FormulaError("#REF!");
      const approx =
        args[3] === undefined || args[3].type === "omitted"
          ? true
          : toBoolean(requireScalar(evaluateExpr(args[3], ctx)));

      if (!approx) {
        for (let r = 0; r < table.rowCount; r++) {
          if (exactMatch(table.rows[r]![0]!, lookupValue, true)) {
            return table.rows[r]![colIndex - 1] ?? null;
          }
        }
        throw new FormulaError("#N/A");
      }

      // Approximate match (ascending sorted first column, same-type match)
      let bestRow = -1;
      for (let r = 0; r < table.rowCount; r++) {
        const candidate = table.rows[r]![0]!;
        if (candidate === null || lookupValue === null) continue;
        if (typeof candidate !== typeof lookupValue) continue;
        const cmp = compareScalars(candidate, lookupValue);
        if (cmp <= 0) {
          if (
            bestRow === -1 ||
            compareScalars(candidate, table.rows[bestRow]![0]!) >= 0
          ) {
            bestRow = r;
          }
        }
      }
      if (bestRow === -1) throw new FormulaError("#N/A");
      return table.rows[bestRow]![colIndex - 1] ?? null;
    }
    case "XLOOKUP": {
      requireArity(name, args, 3, 6);
      const lookupValue = requireScalar(evaluateExpr(args[0]!, ctx));
      const lookupRange = toRange(evaluateExpr(args[1]!, ctx), args[1]);
      const returnRange = toRange(evaluateExpr(args[2]!, ctx), args[2]);
      const lookupItems = flatten1D(lookupRange);
      const returnItems = flatten1D(returnRange);
      if (lookupItems.length !== returnItems.length)
        throw new FormulaError("#VALUE!");

      const matchMode =
        args[4] === undefined || args[4].type === "omitted"
          ? 0
          : Math.trunc(toNumber(requireScalar(evaluateExpr(args[4], ctx))));
      const searchMode =
        args[5] === undefined || args[5].type === "omitted"
          ? 1
          : Math.trunc(toNumber(requireScalar(evaluateExpr(args[5], ctx))));

      const indices = Array.from({ length: lookupItems.length }, (_, i) =>
        searchMode < 0 ? lookupItems.length - 1 - i : i,
      );
      let matchedIndex = -1;
      if (matchMode === 0 || matchMode === 2) {
        for (const i of indices) {
          if (exactMatch(lookupItems[i]!, lookupValue, matchMode === 2)) {
            matchedIndex = i;
            break;
          }
        }
      } else if (matchMode === -1) {
        // Exact match or next smaller item
        for (const i of indices) {
          const item = lookupItems[i]!;
          if (exactMatch(item, lookupValue, false)) {
            matchedIndex = i;
            break;
          }
          if (
            item !== null &&
            lookupValue !== null &&
            typeof item === typeof lookupValue &&
            compareScalars(item, lookupValue) < 0 &&
            (matchedIndex === -1 ||
              compareScalars(item, lookupItems[matchedIndex]!) > 0)
          ) {
            matchedIndex = i;
          }
        }
      } else if (matchMode === 1) {
        // Exact match or next larger item
        for (const i of indices) {
          const item = lookupItems[i]!;
          if (exactMatch(item, lookupValue, false)) {
            matchedIndex = i;
            break;
          }
          if (
            item !== null &&
            lookupValue !== null &&
            typeof item === typeof lookupValue &&
            compareScalars(item, lookupValue) > 0 &&
            (matchedIndex === -1 ||
              compareScalars(item, lookupItems[matchedIndex]!) < 0)
          ) {
            matchedIndex = i;
          }
        }
      } else {
        throw new FormulaError("#VALUE!");
      }

      if (matchedIndex !== -1) return returnItems[matchedIndex] ?? null;
      if (args[3] !== undefined && args[3].type !== "omitted") {
        return evaluateExpr(args[3], ctx);
      }
      throw new FormulaError("#N/A");
    }
    case "INDEX": {
      requireArity(name, args, 2, 3);
      const array = toRange(evaluateExpr(args[0]!, ctx), args[0]);
      const rowNum =
        args[1]!.type === "omitted"
          ? 0
          : Math.trunc(toNumber(requireScalar(evaluateExpr(args[1]!, ctx))));
      const colArg = args[2];
      const hasCol = colArg !== undefined && colArg.type !== "omitted";
      const colNum = hasCol
        ? Math.trunc(toNumber(requireScalar(evaluateExpr(colArg, ctx))))
        : 0;

      // Single-row vector indexed with 1 argument: INDEX(A1:D1, 3)
      if (!hasCol && array.rowCount === 1 && rowNum >= 1) {
        if (rowNum > array.cols) throw new FormulaError("#REF!");
        return array.rows[0]![rowNum - 1] ?? null;
      }
      const r = rowNum === 0 ? 1 : rowNum;
      const c = colNum === 0 ? 1 : colNum;
      if (r < 1 || r > array.rowCount || c < 1 || c > array.cols)
        throw new FormulaError("#REF!");
      return array.rows[r - 1]![c - 1] ?? null;
    }
    case "MATCH": {
      requireArity(name, args, 2, 3);
      const lookupValue = requireScalar(evaluateExpr(args[0]!, ctx));
      const range = toRange(evaluateExpr(args[1]!, ctx), args[1]);
      const items = flatten1D(range);
      const matchType =
        args[2] === undefined || args[2].type === "omitted"
          ? 1
          : Math.trunc(toNumber(requireScalar(evaluateExpr(args[2], ctx))));

      if (matchType === 0) {
        for (let i = 0; i < items.length; i++) {
          if (exactMatch(items[i]!, lookupValue, true)) return i + 1;
        }
        throw new FormulaError("#N/A");
      }
      if (matchType > 0) {
        let best = -1;
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!;
          if (item === null || lookupValue === null) continue;
          if (typeof item !== typeof lookupValue) continue;
          if (compareScalars(item, lookupValue) <= 0) best = i;
          else break;
        }
        if (best === -1) throw new FormulaError("#N/A");
        return best + 1;
      }
      // matchType < 0: descending, smallest value >= lookupValue
      let best = -1;
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        if (item === null || lookupValue === null) continue;
        if (typeof item !== typeof lookupValue) continue;
        if (compareScalars(item, lookupValue) >= 0) best = i;
        else break;
      }
      if (best === -1) throw new FormulaError("#N/A");
      return best + 1;
    }

    // -----------------------------------------------------------------------
    // Date functions (Excel 1900 date serial epoch)
    case "DATE": {
      requireArity(name, args, 3, 3);
      const y = toNumber(requireScalar(evaluateExpr(args[0]!, ctx)));
      const m = toNumber(requireScalar(evaluateExpr(args[1]!, ctx)));
      const d = toNumber(requireScalar(evaluateExpr(args[2]!, ctx)));
      return dateToExcelSerial(y, m, d);
    }
    case "YEAR": {
      requireArity(name, args, 1, 1);
      return excelSerialToDate(
        toNumber(requireScalar(evaluateExpr(args[0]!, ctx))),
      ).year;
    }
    case "MONTH": {
      requireArity(name, args, 1, 1);
      return excelSerialToDate(
        toNumber(requireScalar(evaluateExpr(args[0]!, ctx))),
      ).month;
    }
    case "DAY": {
      requireArity(name, args, 1, 1);
      return excelSerialToDate(
        toNumber(requireScalar(evaluateExpr(args[0]!, ctx))),
      ).day;
    }
    case "TODAY": {
      requireArity(name, args, 0, 0);
      const now = new Date();
      return dateToExcelSerial(
        now.getFullYear(),
        now.getMonth() + 1,
        now.getDate(),
      );
    }
    case "EOMONTH": {
      requireArity(name, args, 2, 2);
      const start = excelSerialToDate(
        toNumber(requireScalar(evaluateExpr(args[0]!, ctx))),
      );
      const months = Math.trunc(
        toNumber(requireScalar(evaluateExpr(args[1]!, ctx))),
      );
      return dateToExcelSerial(start.year, start.month + months + 1, 0);
    }
    case "DATEDIF": {
      requireArity(name, args, 3, 3);
      const startSerial = Math.floor(
        toNumber(requireScalar(evaluateExpr(args[0]!, ctx))),
      );
      const endSerial = Math.floor(
        toNumber(requireScalar(evaluateExpr(args[1]!, ctx))),
      );
      if (startSerial > endSerial) throw new FormulaError("#NUM!");
      const unit = toText(
        requireScalar(evaluateExpr(args[2]!, ctx)),
      ).toUpperCase();
      const s = excelSerialToDate(startSerial);
      const e = excelSerialToDate(endSerial);
      switch (unit) {
        case "D":
          return endSerial - startSerial;
        case "M":
          return (
            (e.year - s.year) * 12 +
            (e.month - s.month) -
            (e.day < s.day ? 1 : 0)
          );
        case "Y":
          return (
            e.year -
            s.year -
            (e.month < s.month || (e.month === s.month && e.day < s.day)
              ? 1
              : 0)
          );
        case "YM": {
          const months =
            (e.year - s.year) * 12 +
            (e.month - s.month) -
            (e.day < s.day ? 1 : 0);
          return months % 12;
        }
        case "YD": {
          const sameYearAnniv = dateToExcelSerial(e.year, s.month, s.day);
          if (sameYearAnniv <= endSerial) return endSerial - sameYearAnniv;
          const prevYearAnniv = dateToExcelSerial(e.year - 1, s.month, s.day);
          return endSerial - prevYearAnniv;
        }
        case "MD": {
          if (e.day >= s.day) return e.day - s.day;
          const prevMonth = e.month === 1 ? 12 : e.month - 1;
          const prevYear = e.month === 1 ? e.year - 1 : e.year;
          return Math.max(0, daysInMonth(prevYear, prevMonth) - s.day + e.day);
        }
        default:
          throw new FormulaError("#NUM!", `unknown DATEDIF unit ${unit}`);
      }
    }

    // -----------------------------------------------------------------------
    // Text functions
    case "CONCAT":
    case "CONCATENATE": {
      requireArity(name, args, 1, 255);
      let out = "";
      for (const arg of args) {
        const val = evaluateExpr(arg, ctx);
        if (isRange(val)) {
          for (const row of val.rows) {
            for (const cell of row) out += toText(cell);
          }
        } else {
          out += toText(val);
        }
      }
      return out;
    }
    case "LEFT": {
      requireArity(name, args, 1, 2);
      const str = toText(requireScalar(evaluateExpr(args[0]!, ctx)));
      const count =
        args[1] === undefined || args[1].type === "omitted"
          ? 1
          : Math.trunc(toNumber(requireScalar(evaluateExpr(args[1], ctx))));
      if (count < 0) throw new FormulaError("#VALUE!");
      return str.slice(0, count);
    }
    case "RIGHT": {
      requireArity(name, args, 1, 2);
      const str = toText(requireScalar(evaluateExpr(args[0]!, ctx)));
      const count =
        args[1] === undefined || args[1].type === "omitted"
          ? 1
          : Math.trunc(toNumber(requireScalar(evaluateExpr(args[1], ctx))));
      if (count < 0) throw new FormulaError("#VALUE!");
      return count === 0 ? "" : str.slice(-count);
    }
    case "MID": {
      requireArity(name, args, 3, 3);
      const str = toText(requireScalar(evaluateExpr(args[0]!, ctx)));
      const start = Math.trunc(
        toNumber(requireScalar(evaluateExpr(args[1]!, ctx))),
      );
      const count = Math.trunc(
        toNumber(requireScalar(evaluateExpr(args[2]!, ctx))),
      );
      if (start < 1 || count < 0) throw new FormulaError("#VALUE!");
      return str.slice(start - 1, start - 1 + count);
    }
    case "LEN": {
      requireArity(name, args, 1, 1);
      return toText(requireScalar(evaluateExpr(args[0]!, ctx))).length;
    }
    case "TRIM": {
      requireArity(name, args, 1, 1);
      return toText(requireScalar(evaluateExpr(args[0]!, ctx)))
        .replace(/^ +| +$/gu, "")
        .replace(/ {2,}/gu, " ");
    }
    case "UPPER": {
      requireArity(name, args, 1, 1);
      return toText(requireScalar(evaluateExpr(args[0]!, ctx))).toUpperCase();
    }
    case "LOWER": {
      requireArity(name, args, 1, 1);
      return toText(requireScalar(evaluateExpr(args[0]!, ctx))).toLowerCase();
    }

    default:
      return evaluateMoreFunctions(name, args, ctx);
  }
}

function flatten1D(range: RangeValue): readonly Scalar[] {
  if (range.rowCount !== 1 && range.cols !== 1)
    throw new FormulaError("#N/A", "expected 1D lookup range");
  if (range.rowCount === 1) return range.rows[0]!;
  return range.rows.map((row) => row[0]!);
}
