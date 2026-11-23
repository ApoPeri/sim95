// A small, sandboxed expression language for custom sensor contours and access gates.
//
// Expressions are parsed into an AST and evaluated by a tree walker. Only numbers,
// whitelisted variables, `let`/`const` bindings and whitelisted functions exist, so an
// expression loaded from a shared scenario file cannot reach any JavaScript global.
//
// Grammar (lowest to highest precedence):
//   program    := (binding (";" | newline))* expr ";"?
//   binding    := ("let" | "const") ident "=" expr
//   expr       := ternary
//   ternary    := or ("?" expr ":" expr)?
//   or         := and ("||" and)*
//   and        := equality ("&&" equality)*
//   equality   := compare (("==" | "!=" | "===" | "!==") compare)*
//   compare    := additive (("<" | "<=" | ">" | ">=") additive)*
//   additive   := term (("+" | "-") term)*
//   term       := unary (("*" | "/" | "%") unary)*
//   unary      := ("-" | "+" | "!") unary | power
//   power      := call ("**" unary)?
//   call       := ident "(" args? ")" | primary
//   primary    := number | ident | "true" | "false" | "(" expr ")" | "[" args? "]"
//
// Values are numbers or (only as function arguments) arrays of numbers / arrays.
// Booleans evaluate to 1 and 0. Line comments start with "//".

export type ExpressionValue = number | readonly ExpressionValue[];

type Node =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "variable"; readonly name: string; readonly slot: number }
  | { readonly kind: "array"; readonly items: readonly Node[] }
  | { readonly kind: "unary"; readonly op: "-" | "+" | "!"; readonly operand: Node }
  | { readonly kind: "binary"; readonly op: string; readonly left: Node; readonly right: Node }
  | { readonly kind: "ternary"; readonly test: Node; readonly then: Node; readonly otherwise: Node }
  | { readonly kind: "call"; readonly name: string; readonly fn: ExpressionFunction; readonly args: readonly Node[] };

interface ExpressionFunction {
  readonly minArgs: number;
  readonly maxArgs: number;
  readonly description: string;
  readonly apply: (args: readonly ExpressionValue[]) => number;
}

export class ExpressionError extends RangeError {
  readonly line: number;
  readonly column: number;
  constructor(message: string, line: number, column: number) {
    super(`${message} (line ${line}, column ${column})`);
    this.line = line;
    this.column = column;
    this.name = "ExpressionError";
  }
}

const DEG = Math.PI / 180;

function num(value: ExpressionValue, name: string): number {
  if (typeof value !== "number") throw new TypeError(`${name} expects a number, not a list`);
  return value;
}

function nums(args: readonly ExpressionValue[], name: string): number[] {
  return args.map(arg => num(arg, name));
}

function unary(description: string, fn: (x: number) => number, name: string): ExpressionFunction {
  return { minArgs: 1, maxArgs: 1, description, apply: args => fn(num(args[0]!, name)) };
}

// Piecewise-linear lookup in a table of [x, y] rows sorted by x; clamps outside the range.
function interpolateTable(table: ExpressionValue, x: number): number {
  if (typeof table === "number" || table.length === 0) throw new TypeError("interp expects a list of [x, y] pairs");
  const rows = table.map(row => {
    if (typeof row === "number" || row.length !== 2 || typeof row[0] !== "number" || typeof row[1] !== "number") throw new TypeError("interp rows must be [x, y] number pairs");
    return [row[0], row[1]] as const;
  });
  for (let index = 1; index < rows.length; index += 1) if (!(rows[index]![0] > rows[index - 1]![0])) throw new TypeError("interp x values must be strictly increasing");
  if (Number.isNaN(x)) return NaN;
  if (x <= rows[0]![0]) return rows[0]![1];
  const last = rows[rows.length - 1]!;
  if (x >= last[0]) return last[1];
  let low = 0;
  let high = rows.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (rows[middle]![0] <= x) low = middle; else high = middle;
  }
  const [x0, y0] = rows[low]!;
  const [x1, y1] = rows[high]!;
  return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
}

export const EXPRESSION_FUNCTIONS: Readonly<Record<string, ExpressionFunction>> = {
  abs: unary("Absolute value", Math.abs, "abs"),
  sign: unary("Sign (-1, 0 or 1)", Math.sign, "sign"),
  sqrt: unary("Square root", Math.sqrt, "sqrt"),
  cbrt: unary("Cube root", Math.cbrt, "cbrt"),
  exp: unary("e^x", Math.exp, "exp"),
  log: unary("Natural logarithm", Math.log, "log"),
  log10: unary("Base-10 logarithm", Math.log10, "log10"),
  log2: unary("Base-2 logarithm", Math.log2, "log2"),
  floor: unary("Round down", Math.floor, "floor"),
  ceil: unary("Round up", Math.ceil, "ceil"),
  round: unary("Round to nearest", Math.round, "round"),
  sin: unary("Sine (radians)", Math.sin, "sin"),
  cos: unary("Cosine (radians)", Math.cos, "cos"),
  tan: unary("Tangent (radians)", Math.tan, "tan"),
  asin: unary("Arcsine (radians)", Math.asin, "asin"),
  acos: unary("Arccosine (radians)", Math.acos, "acos"),
  atan: unary("Arctangent (radians)", Math.atan, "atan"),
  sind: unary("Sine of an angle in degrees", x => Math.sin(x * DEG), "sind"),
  cosd: unary("Cosine of an angle in degrees", x => Math.cos(x * DEG), "cosd"),
  tand: unary("Tangent of an angle in degrees", x => Math.tan(x * DEG), "tand"),
  asind: unary("Arcsine, result in degrees", x => Math.asin(x) / DEG, "asind"),
  acosd: unary("Arccosine, result in degrees", x => Math.acos(x) / DEG, "acosd"),
  atand: unary("Arctangent, result in degrees", x => Math.atan(x) / DEG, "atand"),
  deg: unary("Radians to degrees", x => x / DEG, "deg"),
  rad: unary("Degrees to radians", x => x * DEG, "rad"),
  db: unary("Power ratio to decibels: 10·log10(x)", x => 10 * Math.log10(x), "db"),
  fromDb: unary("Decibels to power ratio: 10^(x/10)", x => 10 ** (x / 10), "fromDb"),
  isFinite: unary("1 if the value is a finite number", x => Number.isFinite(x) ? 1 : 0, "isFinite"),
  atan2: { minArgs: 2, maxArgs: 2, description: "atan2(y, x) in radians", apply: args => { const [y, x] = nums(args, "atan2"); return Math.atan2(y!, x!); } },
  atan2d: { minArgs: 2, maxArgs: 2, description: "atan2(y, x) in degrees", apply: args => { const [y, x] = nums(args, "atan2d"); return Math.atan2(y!, x!) / DEG; } },
  pow: { minArgs: 2, maxArgs: 2, description: "pow(x, y) = x^y", apply: args => { const [x, y] = nums(args, "pow"); return x! ** y!; } },
  min: { minArgs: 1, maxArgs: 64, description: "Smallest argument", apply: args => Math.min(...nums(args, "min")) },
  max: { minArgs: 1, maxArgs: 64, description: "Largest argument", apply: args => Math.max(...nums(args, "max")) },
  hypot: { minArgs: 1, maxArgs: 64, description: "Square root of the sum of squares", apply: args => Math.hypot(...nums(args, "hypot")) },
  clamp: { minArgs: 3, maxArgs: 3, description: "clamp(x, lo, hi)", apply: args => { const [x, lo, hi] = nums(args, "clamp"); return Math.min(Math.max(x!, lo!), hi!); } },
  lerp: { minArgs: 3, maxArgs: 3, description: "lerp(a, b, t) = a + (b − a)·t", apply: args => { const [a, b, t] = nums(args, "lerp"); return a! + (b! - a!) * t!; } },
  step: { minArgs: 2, maxArgs: 2, description: "step(edge, x): 0 below edge, 1 at or above", apply: args => { const [edge, x] = nums(args, "step"); return x! >= edge! ? 1 : 0; } },
  smoothstep: {
    minArgs: 3, maxArgs: 3, description: "smoothstep(e0, e1, x): smooth 0→1 ramp between e0 and e1",
    apply: args => {
      const [e0, e1, x] = nums(args, "smoothstep");
      if (e0 === e1) return x! >= e1! ? 1 : 0;
      const t = Math.min(Math.max((x! - e0!) / (e1! - e0!), 0), 1);
      return t * t * (3 - 2 * t);
    },
  },
  between: { minArgs: 3, maxArgs: 3, description: "between(x, lo, hi): 1 if lo ≤ x ≤ hi", apply: args => { const [x, lo, hi] = nums(args, "between"); return x! >= lo! && x! <= hi! ? 1 : 0; } },
  if: { minArgs: 3, maxArgs: 3, description: "if(test, a, b): a when test is nonzero, else b", apply: args => { const [test, a, b] = nums(args, "if"); return test !== 0 && !Number.isNaN(test) ? a! : b!; } },
  interp: { minArgs: 2, maxArgs: 2, description: "interp([[x0, y0], [x1, y1], …], x): linear table lookup, clamped", apply: args => interpolateTable(args[0]!, num(args[1]!, "interp")) },
};

export const EXPRESSION_CONSTANTS: Readonly<Record<string, number>> = { PI: Math.PI, E: Math.E, C: 299_792_458, true: 1, false: 0, NaN: NaN, Infinity: Infinity };

const KEYWORDS = new Set(["let", "const"]);
const MAX_SOURCE_LENGTH = 8_000;
const MAX_DEPTH = 200;

type Token =
  | { readonly type: "number"; readonly value: number; readonly at: number }
  | { readonly type: "ident"; readonly value: string; readonly at: number }
  | { readonly type: "op"; readonly value: string; readonly at: number }
  | { readonly type: "newline"; readonly at: number }
  | { readonly type: "end"; readonly at: number };

const OPERATORS = ["===", "!==", "**", "<=", ">=", "==", "!=", "&&", "||", "+", "-", "*", "/", "%", "<", ">", "!", "?", ":", "(", ")", "[", "]", ",", ";", "="];

function tokenize(source: string, fail: (message: string, at: number) => never): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\n") { tokens.push({ type: "newline", at: index }); index += 1; continue; }
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    const numberMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(index, index + 64));
    if (numberMatch) {
      tokens.push({ type: "number", value: Number(numberMatch[0]), at: index });
      index += numberMatch[0].length;
      continue;
    }
    const identMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index, index + 128));
    if (identMatch) {
      tokens.push({ type: "ident", value: identMatch[0], at: index });
      index += identMatch[0].length;
      continue;
    }
    const op = OPERATORS.find(candidate => source.startsWith(candidate, index));
    if (!op) fail(`Unexpected character "${char}"`, index);
    tokens.push({ type: "op", value: op, at: index });
    index += op.length;
  }
  tokens.push({ type: "end", at: source.length });
  return tokens;
}

export interface CompiledExpression {
  readonly source: string;
  // Identifiers from the allowed variable list that the expression actually reads.
  readonly variables: readonly string[];
  // Evaluates with variables in the order given to compileExpression; booleans become 1/0
  // and runtime type errors (e.g. a list where a number belongs) yield NaN.
  evaluate(values: ArrayLike<number>): number;
}

export function compileExpression(source: string, variableNames: readonly string[]): CompiledExpression {
  if (typeof source !== "string") throw new ExpressionError("Expression must be text", 1, 1);
  if (source.length > MAX_SOURCE_LENGTH) throw new ExpressionError(`Expression is longer than ${MAX_SOURCE_LENGTH} characters`, 1, 1);
  const position = (at: number): [number, number] => {
    const before = source.slice(0, at).split("\n");
    return [before.length, before[before.length - 1]!.length + 1];
  };
  const fail = (message: string, at: number): never => { const [line, column] = position(at); throw new ExpressionError(message, line, column); };
  const tokens = tokenize(source, fail);
  const inputSlots = new Map(variableNames.map((name, slot) => [name, slot]));
  const localSlots = new Map<string, number>();
  const used = new Set<string>();
  let slotCount = variableNames.length;
  let cursor = 0;
  let depth = 0;

  const peek = (): Token => tokens[cursor]!;
  const skipNewlines = (): void => { while (peek().type === "newline") cursor += 1; };
  const isOp = (value: string): boolean => { const token = peek(); return token.type === "op" && token.value === value; };
  const expectOp = (value: string): void => {
    skipNewlines();
    if (!isOp(value)) fail(`Expected "${value}"`, peek().at);
    cursor += 1;
  };
  const describe = (token: Token): string => token.type === "end" ? "end of expression" : token.type === "newline" ? "line break" : `"${token.value}"`;

  // Inside an expression, line breaks are insignificant; between statements they separate.
  const nextOp = (ops: readonly string[]): string | null => {
    const save = cursor;
    skipNewlines();
    const token = peek();
    if (token.type === "op" && ops.includes(token.value)) { cursor += 1; return token.value; }
    cursor = save;
    return null;
  };

  const enter = (at: number): void => { depth += 1; if (depth > MAX_DEPTH) fail("Expression is nested too deeply", at); };

  const parseExpression = (): Node => {
    enter(peek().at);
    const test = parseBinary(0);
    let node = test;
    if (nextOp(["?"])) {
      const then = parseExpression();
      expectOp(":");
      const otherwise = parseExpression();
      node = { kind: "ternary", test, then, otherwise };
    }
    depth -= 1;
    return node;
  };

  const levels: readonly (readonly string[])[] = [["||"], ["&&"], ["==", "!=", "===", "!=="], ["<", "<=", ">", ">="], ["+", "-"], ["*", "/", "%"]];
  const parseBinary = (level: number): Node => {
    if (level === levels.length) return parseUnary();
    let left = parseBinary(level + 1);
    for (let op = nextOp(levels[level]!); op; op = nextOp(levels[level]!)) {
      const right = parseBinary(level + 1);
      left = { kind: "binary", op: op === "===" ? "==" : op === "!==" ? "!=" : op, left, right };
    }
    return left;
  };

  const parseUnary = (): Node => {
    skipNewlines();
    const token = peek();
    if (token.type === "op" && (token.value === "-" || token.value === "+" || token.value === "!")) {
      cursor += 1;
      enter(token.at);
      const operand = parseUnary();
      depth -= 1;
      return { kind: "unary", op: token.value, operand };
    }
    const base = parsePrimary();
    if (nextOp(["**"])) return { kind: "binary", op: "**", left: base, right: parseUnary() };
    return base;
  };

  const parseArgs = (close: string): Node[] => {
    const args: Node[] = [];
    skipNewlines();
    if (isOp(close)) { cursor += 1; return args; }
    for (;;) {
      args.push(parseExpression());
      if (nextOp([","])) continue;
      expectOp(close);
      return args;
    }
  };

  const parsePrimary = (): Node => {
    skipNewlines();
    const token = peek();
    if (token.type === "number") { cursor += 1; return { kind: "number", value: token.value }; }
    if (token.type === "op" && token.value === "(") {
      cursor += 1;
      const inner = parseExpression();
      expectOp(")");
      return inner;
    }
    if (token.type === "op" && token.value === "[") {
      cursor += 1;
      return { kind: "array", items: parseArgs("]") };
    }
    if (token.type === "ident") {
      cursor += 1;
      const name = token.value;
      if (isOp("(")) {
        cursor += 1;
        const fn = Object.hasOwn(EXPRESSION_FUNCTIONS, name) ? EXPRESSION_FUNCTIONS[name]! : undefined;
        if (!fn) fail(`Unknown function "${name}"`, token.at);
        const args = parseArgs(")");
        if (args.length < fn!.minArgs || args.length > fn!.maxArgs) {
          fail(`${name}() takes ${fn!.minArgs === fn!.maxArgs ? fn!.minArgs : `${fn!.minArgs}–${fn!.maxArgs}`} argument${fn!.maxArgs === 1 ? "" : "s"}, got ${args.length}`, token.at);
        }
        return { kind: "call", name, fn: fn!, args };
      }
      if (KEYWORDS.has(name)) fail(`"${name}" can only start a line`, token.at);
      const local = localSlots.get(name);
      if (local !== undefined) return { kind: "variable", name, slot: local };
      const input = inputSlots.get(name);
      if (input !== undefined) { used.add(name); return { kind: "variable", name, slot: input }; }
      if (Object.hasOwn(EXPRESSION_CONSTANTS, name)) return { kind: "number", value: EXPRESSION_CONSTANTS[name]! };
      if (Object.hasOwn(EXPRESSION_FUNCTIONS, name)) fail(`"${name}" is a function; call it as ${name}(…)`, token.at);
      fail(`Unknown variable "${name}"`, token.at);
    }
    fail(`Unexpected ${describe(token)}`, token.at);
    throw new Error("unreachable");
  };

  const bindings: { readonly slot: number; readonly value: Node }[] = [];
  let result: Node | null = null;
  for (;;) {
    while (peek().type === "newline" || isOp(";")) cursor += 1;
    if (peek().type === "end") break;
    if (result) fail("Only the last line may be a bare expression; earlier lines must be let/const bindings", peek().at);
    const token = peek();
    if (token.type === "ident" && KEYWORDS.has(token.value)) {
      cursor += 1;
      const nameToken = peek();
      if (nameToken.type !== "ident" || KEYWORDS.has(nameToken.value)) fail("Expected a name after let/const", nameToken.at);
      const name = (nameToken as { value: string }).value;
      if (inputSlots.has(name) || localSlots.has(name) || Object.hasOwn(EXPRESSION_CONSTANTS, name) || Object.hasOwn(EXPRESSION_FUNCTIONS, name)) fail(`"${name}" is already defined`, nameToken.at);
      cursor += 1;
      expectOp("=");
      const value = parseExpression();
      const slot = slotCount;
      slotCount += 1;
      localSlots.set(name, slot);
      bindings.push({ slot, value });
    } else {
      result = parseExpression();
    }
    const end = peek();
    if (end.type !== "newline" && end.type !== "end" && !(end.type === "op" && end.value === ";")) fail(`Unexpected ${describe(end)}`, end.at);
  }
  if (!result) {
    if (bindings.length === 0) throw new ExpressionError("Expression is empty", 1, 1);
    throw new ExpressionError("Expression must end with a value, not a let/const binding", ...position(source.length));
  }
  const body = result;
  const frame = new Float64Array(slotCount);
  const inputCount = variableNames.length;

  return {
    source,
    variables: variableNames.filter(name => used.has(name)),
    evaluate(values) {
      for (let index = 0; index < inputCount; index += 1) frame[index] = values[index]!;
      try {
        for (const binding of bindings) frame[binding.slot] = num(evaluateNode(binding.value, frame), "let");
        return num(evaluateNode(body, frame), "result");
      } catch {
        return NaN;
      }
    },
  };
}

function truthy(value: number): boolean {
  return value !== 0 && !Number.isNaN(value);
}

function evaluateNode(node: Node, frame: Float64Array): ExpressionValue {
  switch (node.kind) {
    case "number": return node.value;
    case "variable": return frame[node.slot]!;
    case "array": return node.items.map(item => evaluateNode(item, frame));
    case "unary": {
      const value = num(evaluateNode(node.operand, frame), node.op);
      return node.op === "-" ? -value : node.op === "+" ? value : truthy(value) ? 0 : 1;
    }
    case "ternary": return truthy(num(evaluateNode(node.test, frame), "?")) ? evaluateNode(node.then, frame) : evaluateNode(node.otherwise, frame);
    case "call": return node.fn.apply(node.args.map(arg => evaluateNode(arg, frame)));
    case "binary": {
      if (node.op === "&&") { const left = num(evaluateNode(node.left, frame), "&&"); return truthy(left) ? (truthy(num(evaluateNode(node.right, frame), "&&")) ? 1 : 0) : 0; }
      if (node.op === "||") { const left = num(evaluateNode(node.left, frame), "||"); return truthy(left) ? 1 : (truthy(num(evaluateNode(node.right, frame), "||")) ? 1 : 0); }
      const left = num(evaluateNode(node.left, frame), node.op);
      const right = num(evaluateNode(node.right, frame), node.op);
      switch (node.op) {
        case "+": return left + right;
        case "-": return left - right;
        case "*": return left * right;
        case "/": return left / right;
        case "%": return left % right;
        case "**": return left ** right;
        case "<": return left < right ? 1 : 0;
        case "<=": return left <= right ? 1 : 0;
        case ">": return left > right ? 1 : 0;
        case ">=": return left >= right ? 1 : 0;
        case "==": return left === right ? 1 : 0;
        case "!=": return left !== right ? 1 : 0;
      }
      throw new TypeError(`Unknown operator ${node.op}`);
    }
  }
}
