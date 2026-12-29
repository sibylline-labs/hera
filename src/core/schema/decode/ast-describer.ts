/**
 * Static AST label extraction and pointer-path sanitization helpers.
 *
 * Never reads dynamic filter messages or untrusted runtime values.
 */

import type * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

/**
 * Extracts a safe static string annotation (`expected`, `identifier`, or `title`)
 * from an annotations record without ever reading `message` (which in custom
 * filters can be dynamically synthesized from the rejected value).
 */
export function readStaticAnnotation(
  annotations: Schema.Annotations.Annotations | undefined,
): string | undefined {
  if (!annotations) {
    return undefined;
  }
  if (typeof annotations.expected === "string" && annotations.expected.length > 0) {
    return annotations.expected;
  }
  if (typeof annotations.identifier === "string" && annotations.identifier.length > 0) {
    return annotations.identifier;
  }
  if (typeof annotations.title === "string" && annotations.title.length > 0) {
    return annotations.title;
  }
  return undefined;
}

/**
 * Inspects static `AST.checks` for a static annotation (`expected`, `identifier`, `title`).
 */
export function describeAstChecks(
  checks: ReadonlyArray<SchemaAST.Check<any>> | undefined,
): string | undefined {
  if (!checks || checks.length === 0) {
    return undefined;
  }
  for (let i = checks.length - 1; i >= 0; i--) {
    const check = checks[i];
    if (!check) continue;
    const ann = readStaticAnnotation(check.annotations);
    if (ann !== undefined) {
      return ann;
    }
  }
  return undefined;
}

/**
 * Derives a safe static expectation string from a `SchemaAST.AST` node.
 * Never touches runtime input values.
 */
export function describeAstExpected(ast: SchemaAST.AST): string {
  return describeAst(ast, new Set()) ?? "never";
}

/** `undefined` for a `Suspend` already entered: a union that suspends to itself adds no member. */
function describeAst(ast: SchemaAST.AST, entered: Set<SchemaAST.AST>): string | undefined {
  const fromAnnotation = readStaticAnnotation(ast.annotations);
  if (fromAnnotation !== undefined) {
    return fromAnnotation;
  }
  const fromChecks = describeAstChecks(ast.checks);
  if (fromChecks !== undefined) {
    return fromChecks;
  }
  switch (ast._tag) {
    case "String":
      return "string";
    case "Number":
      return "number";
    case "Boolean":
      return "boolean";
    case "BigInt":
      return "bigint";
    case "Symbol":
      return "symbol";
    case "Null":
      return "null";
    case "Undefined":
      return "undefined";
    case "Void":
      return "void";
    case "Never":
      return "never";
    case "Unknown":
      return "unknown";
    case "Any":
      return "any";
    case "ObjectKeyword":
      return "object";
    case "UniqueSymbol":
      return typeof ast.symbol.description === "string"
        ? `Symbol(${ast.symbol.description})`
        : "symbol";
    case "Literal":
      return typeof ast.literal === "string"
        ? JSON.stringify(ast.literal)
        : String(ast.literal);
    case "Enum":
      return ast.enums.map(([, val]) => JSON.stringify(val)).join(" | ") || "enum";
    case "TemplateLiteral":
      return "template literal";
    case "Arrays":
      return "array";
    case "Objects":
      return "object";
    case "Union": {
      const parts = ast.types.flatMap((member) => describeAst(member, entered) ?? []);
      return parts.length > 0 ? parts.join(" | ") : "never";
    }
    case "Suspend":
      if (entered.has(ast)) {
        return undefined;
      }
      entered.add(ast);
      return describeAst(ast.thunk(), entered);
    case "Declaration":
      return "Declaration";
  }
}

/**
 * Derives a safe static expectation string from a `SchemaAST.Filter<any>`.
 */
export function describeFilterExpected(
  filter: SchemaAST.Filter<any>,
  fallbackAst?: SchemaAST.AST,
): string {
  const fromFilter = readStaticAnnotation(filter.annotations);
  if (fromFilter !== undefined) {
    return fromFilter;
  }
  if (fallbackAst !== undefined) {
    return describeAstExpected(fallbackAst);
  }
  return "constraint satisfaction";
}

type Container = Extract<SchemaAST.AST, { readonly _tag: "Objects" | "Arrays" }>;

/** Marks the declaration `Schema.Class` builds, whose one type parameter is the struct of its fields. */
const CLASS_ANNOTATION = "~constructor";

/**
 * The object and array nodes a path segment may be read against: through `Suspend`, in every `Union`
 * member, in a class's fields, and on both sides of a transformation (an encode answers the wire side
 * for a value of the type side). Each node is visited once, so a recursive schema terminates.
 */
function containersOf(roots: ReadonlyArray<SchemaAST.AST>): ReadonlyArray<Container> {
  const seen = new Set<SchemaAST.AST>();
  const containers: Array<Container> = [];
  const visit = (ast: SchemaAST.AST): void => {
    if (seen.has(ast)) {
      return;
    }
    seen.add(ast);
    ast.encoding?.forEach((link) => visit(link.to));
    switch (ast._tag) {
      case "Suspend":
        visit(ast.thunk());
        break;
      case "Union":
        ast.types.forEach(visit);
        break;
      case "Declaration":
        if (ast.annotations !== undefined && CLASS_ANNOTATION in ast.annotations) {
          ast.typeParameters.forEach(visit);
        }
        break;
      case "Objects":
      case "Arrays":
        containers.push(ast);
    }
  };
  roots.forEach(visit);
  return containers;
}

/** The schema `container` declares for `seg`; none when `seg` can only have come from the input. */
function declaredChild(
  container: Container,
  seg: PropertyKey,
): { readonly types: ReadonlyArray<SchemaAST.AST> } | undefined {
  if (container._tag === "Objects") {
    const types = container.propertySignatures.filter((ps) => ps.name === seg).map((ps) => ps.type);
    return types.length > 0 ? { types } : undefined;
  }
  if (typeof seg !== "number") {
    return undefined;
  }
  const element = seg < container.elements.length ? container.elements[seg] : container.rest[0];
  return { types: element === undefined ? [] : [element] };
}

/** What may sit under a segment no container declares: a record's values, or an array's elements. */
function undeclaredTypes(container: Container): ReadonlyArray<SchemaAST.AST> {
  if (container._tag === "Objects") {
    return container.indexSignatures.map((signature) => signature.type);
  }
  const element = container.rest[0] ?? container.elements[0];
  return element === undefined ? [] : [element];
}

/**
 * Advances through `parentAst` along a `Pointer` segment and decides whether
 * the segment is a static schema key/index or a dynamic untrusted record key.
 *
 * A string or symbol segment prints only when an `Objects` node or a `Schema.Class` at that position
 * declares it in its `propertySignatures`. Any other key may have come from the untrusted input (a
 * `Schema.Record` key, an excess property, a key below `Schema.Unknown`, a leaf, another declaration
 * or no schema at all) and is replaced with `"$key"`. An array index prints.
 * Under a `Union`, a key is declared when any member declares it, and the walk goes on in every
 * member that could hold the next segment, so the answer does not depend on member order.
 */
export function sanitizePointerPath(
  pointerPath: ReadonlyArray<PropertyKey>,
  parentAst: SchemaAST.AST | undefined,
): {
  readonly sanitized: ReadonlyArray<PropertyKey>;
  readonly childAst: SchemaAST.AST | undefined;
} {
  const sanitized: Array<PropertyKey> = [];
  let asts: ReadonlyArray<SchemaAST.AST> = parentAst === undefined ? [] : [parentAst];

  for (const seg of pointerPath) {
    const containers = containersOf(asts);
    if (containers.length === 0) {
      sanitized.push(typeof seg === "number" ? seg : "$key");
      asts = [];
      continue;
    }
    const declared = containers.flatMap((container) => declaredChild(container, seg) ?? []);
    if (declared.length > 0) {
      sanitized.push(seg);
      asts = declared.flatMap((child) => child.types);
    } else {
      sanitized.push(containers.some((container) => container._tag === "Objects") ? "$key" : "$index");
      asts = containers.flatMap(undeclaredTypes);
    }
  }

  const [only] = asts;
  return { sanitized, childAst: asts.length > 1 ? new SchemaAST.Union(asts) : only };
}
