function write(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(write).join(",")}]`
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Readonly<Record<string, unknown>>
    const members = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${write(record[key])}`)
    return `{${members.join(",")}}`
  }
  return JSON.stringify(value)
}

/**
 * The JSON of `value` with every object's keys in code-unit order, so two payloads that differ only
 * in key order are the same text. Stored rows are compared with it: a change to the text it writes
 * makes a repeated enqueue conflict with its own row. A value with no JSON form is `null`.
 */
export function canonicalJson(value: unknown): string {
  // Through JSON first, so `toJSON`, dropped `undefined` members and `NaN` read as they are stored.
  return write(JSON.parse(JSON.stringify(value ?? null) ?? "null"))
}
