/**
 * Splits a `/`-rooted route pattern or URL pathname into its segments without collapsing repeated
 * slashes (`//`). A single trailing `/` on a non-root path is ignored (`"/v1/yaks/"` →
 * `["v1", "yaks"]`), and `"/"` has zero segments (`[]`). Returns `undefined` when `path` does not
 * start with `"/"` or contains `"//"`.
 */
export function routeSegments(path: string): ReadonlyArray<string> | undefined {
  if (!path.startsWith("/") || path.includes("//")) {
    return undefined
  }
  if (path === "/") {
    return []
  }
  const trimmed = path.endsWith("/") ? path.slice(1, -1) : path.slice(1)
  return trimmed.split("/")
}

/**
 * The parameter name of a route pattern segment: `:name` (Hera form) or `{name}` (OpenAPI form,
 * as in a `HeraOpenApiOperation` path), or `undefined` for a literal segment.
 */
export function pathParamName(segment: string): string | undefined {
  if (segment.startsWith(":")) {
    return segment.slice(1)
  }
  if (segment.length > 2 && segment.startsWith("{") && segment.endsWith("}")) {
    return segment.slice(1, -1)
  }
  return undefined
}

/**
 * Whether `pathname` matches a route pattern like `"/v1/orgs/:orgId/keys/{keyId}"`: both are
 * `/`-rooted with no repeated slashes (`//`), have the same segment count, every literal segment is
 * equal, and every `:param` / `{param}` segment is non-empty. A single trailing `/` on either side
 * is ignored. `extractPathParams` reads the values once this holds.
 */
export function matchRoutePath(pattern: string, pathname: string): boolean {
  const patternParts = routeSegments(pattern)
  const pathParts = routeSegments(pathname)
  if (
    patternParts === undefined ||
    pathParts === undefined ||
    patternParts.length !== pathParts.length
  ) {
    return false
  }
  for (let i = 0; i < patternParts.length; i++) {
    const part = patternParts[i] as string
    if (pathParamName(part) === undefined && part !== pathParts[i]) {
      return false
    }
  }
  return true
}

/**
 * Joins a router prefix (`"/v1"`) and a route path (`"/yaks/:id"`) into one pattern, with exactly
 * one `/` between segments, without repairing malformed inputs containing `//`. An empty route
 * path `""` has zero segments, so it joins to the prefix itself (and to `"/"` with no prefix). A
 * malformed input yields a string that `routeSegments` refuses, which `Hera.router` reports at
 * build.
 */
export function joinRoutePath(prefix: string | undefined, path: string): string {
  if (prefix === undefined) {
    return path === "" ? "/" : path
  }
  const prefixParts = routeSegments(prefix)
  const pathParts = path === "" ? [] : routeSegments(path)
  if (prefixParts === undefined || pathParts === undefined) {
    return `${prefix}//${path}`
  }
  return `/${[...prefixParts, ...pathParts].join("/")}`
}

/**
 * Whether `pathname` is `prefix` or extends it at a `/` boundary with no repeated slashes (`//`),
 * so `/v1/yaks` matches `/v1/yaks` and `/v1/yaks/x` and never `/v1/yaksx` or `/v1/yaks//x`.
 */
export function isUnderPrefix(prefix: string, pathname: string): boolean {
  if (
    !prefix.startsWith("/") ||
    prefix.includes("//") ||
    !pathname.startsWith("/") ||
    pathname.includes("//")
  ) {
    return false
  }
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}
