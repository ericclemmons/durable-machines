// A small RFC 6902 JSON Patch: `diff` writes add/remove/replace operations, `applyPatch` runs them.
// Values are JSON: plain objects, arrays, strings, numbers, booleans and null.

import type { JsonPatch } from "./protocol.ts";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const escape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
const unescape = (token: string) => token.replaceAll("~1", "/").replaceAll("~0", "~");
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** The operations that turn `from` into `to`. Arrays of different lengths are replaced whole. */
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
  if (Array.isArray(from) && Array.isArray(to) && from.length === to.length) {
    to.forEach((value, i) => diff(from[i], value, `${path}/${i}`, out));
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
