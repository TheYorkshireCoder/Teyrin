export type MathNode =
  | { readonly kind: "text"; readonly value: string; readonly italic?: boolean }
  | { readonly kind: "operator"; readonly value: string }
  | { readonly kind: "symbol"; readonly value: string }
  | { readonly kind: "space"; readonly size: "thin" | "medium" | "quad" }
  | {
      readonly kind: "frac";
      readonly num: readonly MathNode[];
      readonly den: readonly MathNode[];
    }
  | {
      readonly kind: "sqrt";
      readonly index?: readonly MathNode[];
      readonly body: readonly MathNode[];
    }
  | {
      readonly kind: "script";
      readonly base: MathNode;
      readonly sub?: readonly MathNode[];
      readonly sup?: readonly MathNode[];
    }
  | {
      readonly kind: "styled";
      readonly style: "roman" | "bold" | "italic" | "bb";
      readonly body: readonly MathNode[];
    }
  | {
      readonly kind: "matrix";
      readonly env: string;
      readonly rows: readonly (readonly (readonly MathNode[])[])[];
    }
  | { readonly kind: "group"; readonly children: readonly MathNode[] };

const GREEK_AND_SYMBOLS: Readonly<Record<string, string>> = {
  alpha: "\u03b1",
  beta: "\u03b2",
  gamma: "\u03b3",
  delta: "\u03b4",
  epsilon: "\u03f5",
  varepsilon: "\u03b5",
  zeta: "\u03b6",
  eta: "\u03b7",
  theta: "\u03b8",
  vartheta: "\u03d1",
  iota: "\u03b9",
  kappa: "\u03ba",
  lambda: "\u03bb",
  mu: "\u03bc",
  nu: "\u03bd",
  xi: "\u03be",
  pi: "\u03c0",
  varpi: "\u03d6",
  rho: "\u03c1",
  sigma: "\u03c3",
  tau: "\u03c4",
  upsilon: "\u03c5",
  phi: "\u03d5",
  varphi: "\u03c6",
  chi: "\u03c7",
  psi: "\u03c8",
  omega: "\u03c9",
  Gamma: "\u0393",
  Delta: "\u0394",
  Theta: "\u0398",
  Lambda: "\u039b",
  Xi: "\u039e",
  Pi: "\u03a0",
  Sigma: "\u03a3",
  Upsilon: "\u03a5",
  Phi: "\u03a6",
  Psi: "\u03a8",
  Omega: "\u03a9",
  infty: "\u221e",
  partial: "\u2202",
  nabla: "\u2207",
  hbar: "\u210f",
  ell: "\u2113",
  Re: "\u211c",
  Im: "\u2111",
  aleph: "\u2135",
  emptyset: "\u2205",
  varnothing: "\u2205",
  degree: "\u00b0",
  ldots: "\u2026",
  cdots: "\u22ef",
  dots: "\u2026",
  vdots: "\u22ee",
  ddots: "\u22f1",
};

const OPERATORS: Readonly<Record<string, string>> = {
  sum: "\u2211",
  prod: "\u220f",
  coprod: "\u2210",
  int: "\u222b",
  iint: "\u222c",
  iiint: "\u222d",
  oint: "\u222e",
  pm: "\u00b1",
  mp: "\u2213",
  times: "\u00d7",
  cdot: "\u00b7",
  div: "\u00f7",
  ast: "\u2217",
  star: "\u22c6",
  circ: "\u2218",
  bullet: "\u2022",
  oplus: "\u2295",
  otimes: "\u2297",
  le: "\u2264",
  leq: "\u2264",
  ge: "\u2265",
  geq: "\u2265",
  neq: "\u2260",
  ne: "\u2260",
  approx: "\u2248",
  equiv: "\u2261",
  sim: "\u223c",
  simeq: "\u2243",
  cong: "\u2245",
  propto: "\u221d",
  ll: "\u226a",
  gg: "\u226b",
  to: "\u2192",
  rightarrow: "\u2192",
  leftarrow: "\u2190",
  leftrightarrow: "\u2194",
  Rightarrow: "\u21d2",
  Leftarrow: "\u21d0",
  Leftrightarrow: "\u21d4",
  iff: "\u21d4",
  mapsto: "\u21a6",
  in: "\u2208",
  notin: "\u2209",
  ni: "\u220b",
  subset: "\u2282",
  subseteq: "\u2286",
  supset: "\u2283",
  supseteq: "\u2287",
  cup: "\u222a",
  cap: "\u2229",
  setminus: "\u2216",
  forall: "\u2200",
  exists: "\u2203",
  neg: "\u00ac",
  lnot: "\u00ac",
  land: "\u2227",
  wedge: "\u2227",
  lor: "\u2228",
  vee: "\u2228",
  perp: "\u22a5",
  parallel: "\u2225",
  angle: "\u2220",
};

const NAMED_FUNCTIONS = new Set([
  "sin",
  "cos",
  "tan",
  "cot",
  "sec",
  "csc",
  "arcsin",
  "arccos",
  "arctan",
  "sinh",
  "cosh",
  "tanh",
  "log",
  "ln",
  "exp",
  "lim",
  "limsup",
  "liminf",
  "min",
  "max",
  "sup",
  "inf",
  "det",
  "dim",
  "ker",
  "arg",
  "deg",
  "gcd",
  "lcm",
  "mod",
  "Pr",
]);

interface Cursor {
  readonly src: string;
  pos: number;
}

export function parseLatexMath(expression: string): readonly MathNode[] {
  const cursor: Cursor = { src: expression.trim(), pos: 0 };
  return parseSequence(cursor);
}

function skipWhitespace(c: Cursor): void {
  while (c.pos < c.src.length && /\s/u.test(c.src[c.pos]!)) c.pos += 1;
}

function parseSequence(c: Cursor, stopToken?: string): MathNode[] {
  const nodes: MathNode[] = [];
  while (c.pos < c.src.length) {
    skipWhitespace(c);
    if (c.pos >= c.src.length) break;
    if (stopToken && c.src.startsWith(stopToken, c.pos)) break;
    if (c.src[c.pos] === "}") break;

    const atom = parseAtom(c);
    if (!atom) break;

    // Attach trailing subscripts / superscripts to the atom
    let sub: readonly MathNode[] | undefined;
    let sup: readonly MathNode[] | undefined;
    while (true) {
      skipWhitespace(c);
      const ch = c.src[c.pos];
      if (ch === "_" && !sub) {
        c.pos += 1;
        sub = parseArg(c);
      } else if (ch === "^" && !sup) {
        c.pos += 1;
        sup = parseArg(c);
      } else {
        break;
      }
    }

    if (sub || sup) {
      nodes.push({ kind: "script", base: atom, sub, sup });
    } else {
      nodes.push(atom);
    }
  }
  return nodes;
}

function parseArg(c: Cursor): readonly MathNode[] {
  skipWhitespace(c);
  if (c.pos >= c.src.length) return [];
  if (c.src[c.pos] === "{") {
    c.pos += 1;
    const inner = parseSequence(c);
    if (c.src[c.pos] === "}") c.pos += 1;
    return inner;
  }
  const single = parseAtom(c);
  return single ? [single] : [];
}

function parseOptionalBracketArg(c: Cursor): readonly MathNode[] | undefined {
  skipWhitespace(c);
  if (c.src[c.pos] !== "[") return undefined;
  c.pos += 1;
  const inner = parseSequence(c, "]");
  if (c.src[c.pos] === "]") c.pos += 1;
  return inner;
}

function readCommandName(c: Cursor): string {
  const start = c.pos;
  if (c.pos < c.src.length && /[A-Za-z]/u.test(c.src[c.pos]!)) {
    while (c.pos < c.src.length && /[A-Za-z]/u.test(c.src[c.pos]!)) c.pos += 1;
    return c.src.slice(start, c.pos);
  }
  if (c.pos < c.src.length) {
    c.pos += 1;
    return c.src[start]!;
  }
  return "";
}

function parseAtom(c: Cursor): MathNode | null {
  skipWhitespace(c);
  if (c.pos >= c.src.length) return null;
  const ch = c.src[c.pos]!;

  if (ch === "{") {
    c.pos += 1;
    const children = parseSequence(c);
    if (c.src[c.pos] === "}") c.pos += 1;
    return { kind: "group", children };
  }

  if (ch === "\\") {
    c.pos += 1;
    const cmd = readCommandName(c);
    return parseCommand(c, cmd);
  }

  // Numbers
  if (/[0-9]/u.test(ch)) {
    const start = c.pos;
    while (c.pos < c.src.length && /[0-9.]/u.test(c.src[c.pos]!)) c.pos += 1;
    return { kind: "text", value: c.src.slice(start, c.pos), italic: false };
  }

  // Single variable letter (rendered italic in math mode)
  if (/[A-Za-z]/u.test(ch)) {
    c.pos += 1;
    return { kind: "text", value: ch, italic: true };
  }

  // Binary/relation ASCII operators
  if (/[+\-=<>]/u.test(ch)) {
    c.pos += 1;
    return { kind: "operator", value: ch === "-" ? "\u2212" : ch };
  }

  c.pos += 1;
  return { kind: "text", value: ch, italic: false };
}

function parseCommand(c: Cursor, cmd: string): MathNode {
  if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
    const num = parseArg(c);
    const den = parseArg(c);
    return { kind: "frac", num, den };
  }
  if (cmd === "sqrt") {
    const index = parseOptionalBracketArg(c);
    const body = parseArg(c);
    return { kind: "sqrt", ...(index ? { index } : {}), body };
  }
  if (cmd === "text" || cmd === "mathrm" || cmd === "operatorname") {
    return { kind: "styled", style: "roman", body: parseRawTextArg(c) };
  }
  if (cmd === "mathbf" || cmd === "boldsymbol") {
    return { kind: "styled", style: "bold", body: parseArg(c) };
  }
  if (cmd === "mathit") {
    return { kind: "styled", style: "italic", body: parseArg(c) };
  }
  if (cmd === "mathbb") {
    return { kind: "styled", style: "bb", body: parseArg(c) };
  }
  if (cmd === "left" || cmd === "right") {
    skipWhitespace(c);
    const delim = c.src[c.pos] ?? "";
    if (delim === "\\") {
      c.pos += 1;
      const esc = readCommandName(c);
      return {
        kind: "symbol",
        value: esc === "{" || esc === "}" ? esc : esc === "|" ? "\u2225" : "",
      };
    }
    if (delim) c.pos += 1;
    return { kind: "symbol", value: delim === "." ? "" : delim };
  }
  if (cmd === "begin") {
    const env = readRawBraceGroup(c);
    return parseEnvironment(c, env);
  }
  if (cmd === "," || cmd === ":") return { kind: "space", size: "thin" };
  if (cmd === ";") return { kind: "space", size: "medium" };
  if (cmd === "quad" || cmd === "qquad") return { kind: "space", size: "quad" };
  if (
    cmd === "{" ||
    cmd === "}" ||
    cmd === "%" ||
    cmd === "_" ||
    cmd === "&" ||
    cmd === "$"
  ) {
    return { kind: "symbol", value: cmd };
  }
  if (cmd in GREEK_AND_SYMBOLS) {
    return { kind: "symbol", value: GREEK_AND_SYMBOLS[cmd]! };
  }
  if (cmd in OPERATORS) {
    return { kind: "operator", value: OPERATORS[cmd]! };
  }
  if (NAMED_FUNCTIONS.has(cmd)) {
    return { kind: "text", value: cmd, italic: false };
  }
  return { kind: "text", value: cmd, italic: false };
}

function readRawBraceGroup(c: Cursor): string {
  skipWhitespace(c);
  if (c.src[c.pos] !== "{") return "";
  c.pos += 1;
  const start = c.pos;
  let depth = 1;
  while (c.pos < c.src.length && depth > 0) {
    if (c.src[c.pos] === "{") depth += 1;
    else if (c.src[c.pos] === "}") depth -= 1;
    if (depth > 0) c.pos += 1;
  }
  const value = c.src.slice(start, c.pos);
  if (c.src[c.pos] === "}") c.pos += 1;
  return value;
}

function parseRawTextArg(c: Cursor): readonly MathNode[] {
  const raw = readRawBraceGroup(c);
  return raw ? [{ kind: "text", value: raw, italic: false }] : [];
}

function parseEnvironment(c: Cursor, env: string): MathNode {
  const endMarker = `\\end{${env}}`;
  const endIdx = c.src.indexOf(endMarker, c.pos);
  const body = endIdx >= 0 ? c.src.slice(c.pos, endIdx) : c.src.slice(c.pos);
  c.pos = endIdx >= 0 ? endIdx + endMarker.length : c.src.length;

  const rawRows = body
    .split(/\\\\/u)
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
  const rows = rawRows.map((row) =>
    row.split("&").map((cell) => parseLatexMath(cell)),
  );
  return { kind: "matrix", env, rows };
}
