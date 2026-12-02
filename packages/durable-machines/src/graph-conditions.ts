// The conditions in a transition function, read from its source.
//
// XState v6 guards are plain `if`s and ternaries inside transition functions, so
// `machineToJSON` keeps them only as `@code` text. This finds, for each literal
// target, the condition it sits under: an `if (…)` or a `… ? … : …`. A target in an
// `else` branch, or after the other targets' conditions, is "else". The diagrams
// show these on the edges, so a decision never looks unconditional.
//
// It reads the same simple shapes graph coverage accepts. Positions are UTF-16 code units.

type Scope = { start: number; end: number; label: string };

const OPEN = "([{";
const CLOSE = ")]}";

/** The source with strings and comments blanked out, so brackets inside them don't count. */
function mask(code: string) {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const c = code.charAt(i);
    const next = code.charAt(i + 1);
    let end = i + 1;
    if (c === "/" && next === "/") {
      const newline = code.indexOf("\n", i);
      end = newline < 0 ? code.length : newline;
    } else if (c === "/" && next === "*") {
      const close = code.indexOf("*/", i + 2);
      end = close < 0 ? code.length : close + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      end = i + 1;
      while (end < code.length && code.charAt(end) !== c) end += code.charAt(end) === "\\" ? 2 : 1;
      end = Math.min(end + 1, code.length);
      out += c + " ".repeat(Math.max(0, end - i - 2)) + (end - i > 1 ? c : "");
      i = end;
      continue;
    } else {
      out += c;
      i = end;
      continue;
    }
    out += " ".repeat(end - i);
    i = end;
  }
  return out;
}

function closeOf(m: string, open: number) {
  let depth = 0;
  for (let j = open; j < m.length; j++) {
    const c = m.charAt(j);
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c) && --depth === 0) return j;
  }
  return m.length - 1;
}

const skipSpace = (m: string, i: number) => {
  let j = i;
  while (j < m.length && /\s/.test(m.charAt(j))) j++;
  return j;
};

/** Where a statement that starts at `i` ends: a `;` or line break outside brackets, or its block's close. */
function statementEnd(m: string, i: number) {
  let depth = 0;
  for (let j = i; j < m.length; j++) {
    const c = m.charAt(j);
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) {
      if (depth === 0) return j;
      depth--;
    } else if (depth === 0 && (c === ";" || c === "\n")) return j;
  }
  return m.length;
}

function bodyAfter(m: string, i: number) {
  const start = skipSpace(m, i);
  return { start, end: m.charAt(start) === "{" ? closeOf(m, start) : statementEnd(m, start) };
}

const isTernary = (m: string, q: number) =>
  m.charAt(q) === "?" && !"?.".includes(m.charAt(q + 1)) && m.charAt(q - 1) !== "?";

/** The start of the condition before a ternary's `?`. */
function conditionStart(m: string, q: number) {
  let depth = 0;
  for (let j = q - 1; j >= 0; j--) {
    const c = m.charAt(j);
    if (CLOSE.includes(c)) depth++;
    else if (OPEN.includes(c)) {
      if (depth === 0) return j + 1;
      depth--;
    } else if (depth > 0) continue;
    else if (",;:?".includes(c)) return j + 1;
    else if (c === ">" && m.charAt(j - 1) === "=") return j + 1;
    else if (c === "=" && m.charAt(j + 1) !== "=" && !"=!<>".includes(m.charAt(j - 1)))
      return j + 1;
    else if (/\breturn$/.test(m.slice(Math.max(0, j - 5), j + 1))) return j + 1;
  }
  return 0;
}

/** The `:` that ends a ternary's first branch, or -1. */
function colonOf(m: string, q: number) {
  let depth = 0;
  let nested = 0;
  for (let j = q + 1; j < m.length; j++) {
    const c = m.charAt(j);
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) {
      if (depth === 0) return -1;
      depth--;
    } else if (depth > 0) continue;
    else if (isTernary(m, j)) nested++;
    else if (c === ":") {
      if (nested === 0) return j;
      nested--;
    } else if (c === ";") return -1;
  }
  return -1;
}

/** Where the expression after a ternary's `:` ends. */
function expressionEnd(m: string, i: number) {
  let depth = 0;
  for (let j = i; j < m.length; j++) {
    const c = m.charAt(j);
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) {
      if (depth === 0) return j;
      depth--;
    } else if (depth === 0 && (c === "," || c === ";")) return j;
  }
  return m.length;
}

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();

function scopesOf(code: string, m: string): Scope[] {
  const scopes: Scope[] = [];
  for (const match of m.matchAll(/\bif\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = closeOf(m, open);
    const body = bodyAfter(m, close + 1);
    scopes.push({ ...body, label: tidy(code.slice(open + 1, close)) });
    const after = skipSpace(m, body.end + 1);
    if (m.startsWith("else", after) && !/\w/.test(m.charAt(after + 4)))
      scopes.push({ ...bodyAfter(m, after + 4), label: "else" });
  }
  for (let q = 0; q < m.length; q++) {
    if (!isTernary(m, q)) continue;
    const colon = colonOf(m, q);
    if (colon < 0) continue;
    scopes.push({ start: q, end: colon, label: tidy(code.slice(conditionStart(m, q), q)) });
    scopes.push({ start: colon, end: expressionEnd(m, colon + 1), label: "else" });
  }
  return scopes;
}

/**
 * Each literal target in a transition function's source, with the conditions that lead to it.
 * A target no condition encloses is "else" when other targets are conditional, else it has none.
 */
export function conditionsOf(code: string): Map<string, string[]> {
  const m = mask(code);
  const scopes = scopesOf(code, m);
  const found = [...code.matchAll(/target:\s*["'`]([^"'`]+)["'`]/g)].map((match) => {
    const inner = scopes
      .filter((s) => s.start <= match.index && match.index <= s.end)
      .toSorted((a, b) => a.end - a.start - (b.end - b.start));
    const [innermost] = inner;
    return { target: match[1] ?? "", label: innermost?.label };
  });
  const result = new Map<string, string[]>();
  // Every branch goes to the same state, one of them unconditionally: the conditions only
  // choose what else changes.
  if (new Set(found.map((f) => f.target)).size < 2 && found.some((f) => !f.label)) return result;
  const anyConditional = found.some((f) => f.label);
  for (const { target, label } of found) {
    const text = label ?? (anyConditional ? "else" : undefined);
    if (!text) continue;
    const list = result.get(target) ?? [];
    if (!list.includes(text)) list.push(text);
    result.set(target, list);
  }
  return result;
}
