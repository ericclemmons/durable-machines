// A small RFC 6902 JSON Patch: `diff` writes add/remove/replace operations, `applyPatch` runs them.
// Values are JSON: plain objects, arrays, strings, numbers, booleans and null.

import type { JsonPatch } from "./protocol.ts";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const escape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
const unescape = (token: string) => token.replaceAll("~1", "/").replaceAll("~0", "~");
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * The operations that turn `from` into `to`. Arrays are compared index by index; a longer
 * one gets `add`s at its tail, a shorter one `remove`s from the end, so a push is one op.
 */
export function diff(from: unknown, to: unknown, path = "", out: JsonPatch = []): JsonPatch {
  if (same(from, to)) return out;
  if (isObject(from) && isObject(to)) {
    for (const key of Object.keys(from)) if (!(key in to)) out.push({ op: "remove", path: `${path}/${escape(key)}` });
    for (const [key, value] of Object.entries(to)) {
      if (key in from) diff(from[key], value, `${path}/${escape(key)}`, out);
      else out.push({ op: "add", path: `${path}/${escape(key)}`, value });
    }
    return out;
  }
  if (Array.isArray(from) && Array.isArray(to)) {
    const shared = Math.min(from.length, to.length);
    for (let i = 0; i < shared; i++) diff(from[i], to[i], `${path}/${i}`, out);
    for (let i = shared; i < to.length; i++) out.push({ op: "add", path: `${path}/${i}`, value: to[i] });
    for (let i = from.length - 1; i >= shared; i--) out.push({ op: "remove", path: `${path}/${i}` });
    return out;
  }
  out.push({ op: "replace", path, value: to });
  return out;
}

/** `doc` with `patch` applied. `doc` isn't changed. */
export function applyPatch<T>(doc: T, patch: JsonPatch): T {
  let root: unknown = structuredClone(doc);
  for (const operation of patch) {
    const value = structuredClone(operation.value);
    if (operation.path === "") {
      root = operation.op === "remove" ? null : value;
      continue;
    }
    const tokens = operation.path.slice(1).split("/").map(unescape);
    const last = tokens.pop()!;
    let parent = root as Record<string, unknown> | unknown[];
    for (const token of tokens) parent = (Array.isArray(parent) ? parent[Number(token)] : parent[token]) as typeof parent;
    if (Array.isArray(parent)) {
      const index = last === "-" ? parent.length : Number(last);
      if (operation.op === "add") parent.splice(index, 0, value);
      else if (operation.op === "remove") parent.splice(index, 1);
      else parent[index] = value;
    } else if (operation.op === "remove") delete parent[last];
    else parent[last] = value;
  }
  return root as T;
}
