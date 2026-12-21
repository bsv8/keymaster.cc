/**
 * Development-only JavaScript evaluation helpers.
 *
 * Snippets run as an expression first (console style, awaits allowed);
 * only when that does not compile are they retried as an async function
 * body. A runtime failure never triggers the second form, so a snippet's
 * side effects execute at most once.
 */

type SnippetFunction = ($km: unknown) => Promise<unknown>;

function compileExpression(code: string): SnippetFunction {
  const trimmed = code.trim().replace(/;$/u, "");
  return new Function("$km", `return (async () => (${trimmed}))();`) as SnippetFunction;
}

function compileBody(code: string): SnippetFunction {
  return new Function("$km", `return (async () => {\n${code}\n})();`) as SnippetFunction;
}

export function compileDevLogSnippet(code: string): SnippetFunction {
  try {
    return compileExpression(code);
  } catch {
    return compileBody(code);
  }
}

export async function executeDevLogSnippet(code: string, km: unknown): Promise<unknown> {
  const fn = compileDevLogSnippet(code);
  return fn(km);
}

const MAX_DEPTH = 5;
const MAX_ITEMS = 200;
const MAX_STRING = 2_000;
const MAX_RESULT_BYTES = 256 * 1024;

function truncateString(value: string): string {
  return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function serializeValue(value: unknown, depth: number, seen: Set<object>): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "undefined": return { $type: "undefined" };
    case "boolean": return value;
    case "number":
      return Number.isFinite(value) ? value : { $type: "number", value: String(value) };
    case "string": return truncateString(value);
    case "bigint": return { $type: "bigint", value: value.toString() };
    case "symbol": return { $type: "symbol", value: String(value) };
    case "function": return { $type: "function", name: (value as { name?: string }).name || "anonymous" };
  }
  const object = value as object;
  if (seen.has(object)) return { $type: "circular" };
  if (object instanceof Date) {
    return Number.isNaN(object.getTime()) ? { $type: "date", value: "Invalid Date" } : { $type: "date", value: object.toISOString() };
  }
  if (object instanceof Error) {
    return { $type: "error", name: object.name, message: truncateString(object.message) };
  }
  if (ArrayBuffer.isView(object)) {
    return { $type: "binary", kind: object.constructor.name, byteLength: (object as ArrayBufferView).byteLength };
  }
  if (object instanceof ArrayBuffer) {
    return { $type: "binary", kind: "ArrayBuffer", byteLength: object.byteLength };
  }
  if (depth >= MAX_DEPTH) return { $type: "truncated" };
  seen.add(object);
  try {
    if (Array.isArray(object)) {
      const items = object.slice(0, MAX_ITEMS).map((item) => serializeValue(item, depth + 1, seen));
      if (object.length > MAX_ITEMS) items.push({ $type: "truncated", omitted: object.length - MAX_ITEMS });
      return items;
    }
    if (object instanceof Map) {
      const entries = [...object.entries()].slice(0, MAX_ITEMS).map(([k, v]) => [
        serializeValue(k, depth + 1, seen), serializeValue(v, depth + 1, seen),
      ]);
      return { $type: "map", entries };
    }
    if (object instanceof Set) {
      return { $type: "set", values: [...object.values()].slice(0, MAX_ITEMS).map((v) => serializeValue(v, depth + 1, seen)) };
    }
    const keys = Object.keys(object).slice(0, MAX_ITEMS);
    const record: Record<string, unknown> = {};
    for (const key of keys) {
      try {
        record[key] = serializeValue((object as Record<string, unknown>)[key], depth + 1, seen);
      } catch {
        record[key] = { $type: "unreadable" };
      }
    }
    if (isPlainObject(object)) return record;
    return { $type: "object", name: object.constructor?.name || "Object", value: record };
  } finally {
    seen.delete(object);
  }
}

/**
 * Convert an evaluation result into a bounded, JSON-safe shape for the
 * wire. This is a transport bound, not redaction: debug results are not
 * written to the log store, and log events keep their own sanitizer.
 */
export function serializeEvalValue(value: unknown): unknown {
  const serialized = serializeValue(value, 0, new Set());
  try {
    const text = JSON.stringify(serialized) ?? "";
    if (text.length > MAX_RESULT_BYTES) {
      return { $type: "truncated", preview: `${text.slice(0, 1000)}…` };
    }
  } catch {
    return { $type: "unserializable" };
  }
  return serialized;
}
