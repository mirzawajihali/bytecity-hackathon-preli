// JSON helpers.
//
// JSON.parse turns `100.0` into 100, which would hide an invalid amount.
// The reviver below sees the source text of every number (Node 21+) and
// wraps non-integer literals so validation can reject them.

export class FloatValue {
  constructor(public value: number) {}
  toJSON() {
    return this.value;
  }
}

export function parseBody(text: string): unknown {
  return JSON.parse(text, function (_key, value, context?: { source?: string }) {
    if (typeof value === "number" && context?.source && /[.eE]/.test(context.source)) {
      return new FloatValue(value);
    }
    return value;
  });
}

// Stable JSON with sorted keys, used to compare duplicate payloads.
export function canonical(value: unknown): string {
  if (value instanceof FloatValue) return JSON.stringify(value.value) + "f";
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical((value as any)[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function isObject(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof FloatValue);
}
