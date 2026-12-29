export const SECRET_FIELD_KEY =
  /token|secret|key|authorization|password|cookie|credential/i

export const REDACTED_FIELD = "[REDACTED]"
/** Stands in for a member that throws when it is read. */
export const UNREADABLE_FIELD = "[UNREADABLE]"
/** Stands in for a member nested too deep, or a container with too many members. */
export const TRUNCATED_FIELD = "[TRUNCATED]"

/** Below the top level a bare `key` or `keys` is an ordinary identifier, so it is not masked there. */
export function isNestedSecretName(name: unknown): boolean {
  return (
    typeof name === "string" &&
    name !== "key" &&
    name !== "keys" &&
    SECRET_FIELD_KEY.test(name)
  )
}

/** Writes an own data property, so a `__proto__` key stays data and never sets the prototype. */
export function setOwn(target: object, name: PropertyKey, value: unknown): void {
  Object.defineProperty(target, name, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}
