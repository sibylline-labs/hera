/**
 * Normalizes the wire (encoded) side of an Effect `Schema` before JSON Schema export.
 *
 * `Schema.toJsonSchemaDocument` compiles `Schema.toCodecJson(schema)`, which maps `Undefined`
 * (`Schema.optional`, `Schema.withDecodingDefault`, `Schema.OptionFromOptional`, `Schema.UndefinedOr`)
 * to `{ "type": "null" }`. Hera's HTTP decoders (`HeraSchema`) and agent tool argument decoders
 * (`Hera.agentTool` `prepareArguments` / `execute`) run directly on `schema` and reject `null` for
 * `Undefined` while accepting `null` for `Null`, `Void`, and wire encodings targeting `Null`.
 * Dropping wire-side `Undefined` union arms (and mapping standalone wire `Undefined` to `Never`)
 * keeps exported OpenAPI and agent tool JSON Schemas aligned with runtime decoders without
 * post-processing Effect's JSON Schema output.
 */

import * as Schema from "effect/Schema"
import * as SchemaAST from "effect/SchemaAST"

interface BodyEntry {
  readonly source: SchemaAST.AST
  readonly bodyFree: SchemaAST.AST
}

type SimpleLeafTag =
  | "Null"
  | "Undefined"
  | "Void"
  | "Never"
  | "Unknown"
  | "Any"
  | "String"
  | "Number"
  | "Boolean"
  | "BigInt"
  | "Symbol"
  | "ObjectKeyword"

type SimpleLeafCtor = new (
  annotations?: Schema.Annotations.Annotations,
  checks?: SchemaAST.Checks,
  encoding?: SchemaAST.Encoding,
  context?: SchemaAST.Context
) => SchemaAST.AST

const SIMPLE_LEAF_CTORS: Record<SimpleLeafTag, SimpleLeafCtor> = {
  Null: SchemaAST.Null,
  Undefined: SchemaAST.Undefined,
  Void: SchemaAST.Void,
  Never: SchemaAST.Never,
  Unknown: SchemaAST.Unknown,
  Any: SchemaAST.Any,
  String: SchemaAST.String,
  Number: SchemaAST.Number,
  Boolean: SchemaAST.Boolean,
  BigInt: SchemaAST.BigInt,
  Symbol: SchemaAST.Symbol,
  ObjectKeyword: SchemaAST.ObjectKeyword,
}

function isWireUndefined(ast: SchemaAST.AST, seen: Set<SchemaAST.AST>): boolean {
  if (seen.has(ast)) return false
  seen.add(ast)
  if (ast.encoding !== undefined) {
    const last = ast.encoding[ast.encoding.length - 1]
    return last !== undefined && isWireUndefined(last.to, seen)
  }
  switch (ast._tag) {
    case "Undefined":
      return true
    case "Union":
      return ast.types.length > 0 && ast.types.every((member) => isWireUndefined(member, seen))
    case "Suspend":
      return isWireUndefined(ast.thunk(), seen)
    default:
      return false
  }
}

function applyContext(ast: SchemaAST.AST, context: SchemaAST.Context | undefined): SchemaAST.AST {
  if (context === undefined) return ast
  let schema: Schema.Top = Schema.make(ast)
  if (context.isOptional && !ast.context?.isOptional) schema = Schema.optionalKey(schema)
  if (context.isMutable && !ast.context?.isMutable) schema = Schema.mutableKey(schema)
  if (context.annotations !== undefined) schema = schema.pipe(Schema.annotateKey(context.annotations))
  return schema.ast
}

function sameBody(a: SchemaAST.AST, b: SchemaAST.AST): boolean {
  if (a._tag !== b._tag || a.annotations !== b.annotations || a.checks !== b.checks || a.encoding !== b.encoding) {
    return false
  }
  switch (a._tag) {
    case "Objects": {
      const o = b as SchemaAST.Objects
      return a.propertySignatures === o.propertySignatures && a.indexSignatures === o.indexSignatures && a.encodingChecks === o.encodingChecks
    }
    case "Arrays": {
      const o = b as SchemaAST.Arrays
      return a.isMutable === o.isMutable && a.elements === o.elements && a.rest === o.rest && a.encodingChecks === o.encodingChecks
    }
    case "Union": {
      const o = b as SchemaAST.Union
      return a.types === o.types && a.options === o.options && a.encodingChecks === o.encodingChecks
    }
    case "Declaration": {
      const o = b as SchemaAST.Declaration
      return a.typeParameters === o.typeParameters && a.run === o.run && a.encodingChecks === o.encodingChecks && a.encodingRun === o.encodingRun
    }
    case "Suspend":
      return a.thunk === (b as SchemaAST.Suspend).thunk
    case "Literal":
      return a.literal === (b as SchemaAST.Literal).literal
    case "UniqueSymbol":
      return a.symbol === (b as SchemaAST.UniqueSymbol).symbol
    case "Enum":
      return a.enums === (b as SchemaAST.Enum).enums
    case "TemplateLiteral":
      return a.parts === (b as SchemaAST.TemplateLiteral).parts
    default:
      return a.encoding !== undefined
  }
}

function cloneBodyWithEncoding(ast: SchemaAST.AST, encoding: SchemaAST.Encoding): SchemaAST.AST {
  switch (ast._tag) {
    case "Objects":
      return new SchemaAST.Objects(ast.propertySignatures, ast.indexSignatures, ast.annotations, ast.checks, encoding, undefined, ast.encodingChecks)
    case "Arrays":
      return new SchemaAST.Arrays(ast.isMutable, ast.elements, ast.rest, ast.annotations, ast.checks, encoding, undefined, ast.encodingChecks)
    case "Union":
      return new SchemaAST.Union(ast.types, ast.options, ast.annotations, ast.checks, encoding, undefined, ast.encodingChecks)
    case "Declaration":
      return new SchemaAST.Declaration(ast.typeParameters, ast.run, ast.annotations, ast.checks, encoding, undefined, ast.encodingChecks, ast.encodingRun)
    case "Suspend":
      return new SchemaAST.Suspend(ast.thunk, ast.annotations, undefined, encoding, undefined)
    case "Literal":
      return new SchemaAST.Literal(ast.literal, ast.annotations, ast.checks, encoding, undefined)
    case "UniqueSymbol":
      return new SchemaAST.UniqueSymbol(ast.symbol, ast.annotations, ast.checks, encoding, undefined)
    case "Enum":
      return new SchemaAST.Enum(ast.enums, ast.annotations, ast.checks, encoding, undefined)
    case "TemplateLiteral":
      return new SchemaAST.TemplateLiteral(ast.parts, ast.annotations, ast.checks, encoding, undefined)
    default:
      return new SIMPLE_LEAF_CTORS[ast._tag](ast.annotations, ast.checks, encoding, undefined)
  }
}

/** Rewrites wire-side `SchemaAST.Undefined` branches out of `root` while preserving `bodyOwners`. */
export function wireAst(root: SchemaAST.AST): SchemaAST.AST {
  const seen = new WeakMap<SchemaAST.AST, SchemaAST.AST>()
  const bodies: Array<BodyEntry> = []
  const remember = (node: SchemaAST.AST, value: SchemaAST.AST): SchemaAST.AST => {
    seen.set(node, value)
    return value
  }
  const findSharedBody = (ast: SchemaAST.AST): SchemaAST.AST | undefined =>
    bodies.find((entry) => sameBody(entry.source, ast))?.bodyFree

  const walk = (ast: SchemaAST.AST): SchemaAST.AST => {
    const cached = seen.get(ast)
    if (cached !== undefined) return cached

    if (ast.encoding !== undefined) {
      const lastIndex = ast.encoding.length - 1
      const last = ast.encoding[lastIndex]
      if (last === undefined) return remember(ast, ast)
      const nextTo = walk(last.to)
      if (nextTo === last.to) return remember(ast, ast)
      const shared = findSharedBody(ast)
      if (shared !== undefined) return remember(ast, applyContext(shared, ast.context))
      const nextEncoding = [...ast.encoding.slice(0, lastIndex), new SchemaAST.Link(nextTo, last.transformation)] as unknown as SchemaAST.Encoding
      const bodyFree = cloneBodyWithEncoding(ast, nextEncoding)
      bodies.push({ source: ast, bodyFree })
      return remember(ast, applyContext(bodyFree, ast.context))
    }

    const shared = findSharedBody(ast)
    if (shared !== undefined) return remember(ast, applyContext(shared, ast.context))

    if (ast._tag === "Suspend") {
      let resolved: SchemaAST.AST | undefined
      const bodyFree = new SchemaAST.Suspend(() => (resolved ??= walk(ast.thunk())), ast.annotations, undefined, undefined, undefined)
      bodies.push({ source: ast, bodyFree })
      return remember(ast, applyContext(bodyFree, ast.context))
    }

    let bodyFree: SchemaAST.AST
    switch (ast._tag) {
      case "Undefined":
        bodyFree = new SchemaAST.Never(ast.annotations, undefined, undefined, undefined)
        break
      case "Objects": {
        const props = SchemaAST.mapOrSame(ast.propertySignatures, (ps) => {
          const nextType = walk(ps.type)
          return nextType === ps.type ? ps : new SchemaAST.PropertySignature(ps.name, nextType)
        })
        const indexes = SchemaAST.mapOrSame(ast.indexSignatures, (is) => {
          const nextParam = walk(is.parameter)
          const nextType = walk(is.type)
          return nextParam === is.parameter && nextType === is.type ? is : new SchemaAST.IndexSignature(nextParam, nextType)
        })
        if (props === ast.propertySignatures && indexes === ast.indexSignatures) return remember(ast, ast)
        bodyFree = new SchemaAST.Objects(props, indexes, ast.annotations, ast.checks, undefined, undefined, ast.encodingChecks)
        break
      }
      case "Arrays": {
        const elements = SchemaAST.mapOrSame(ast.elements, walk)
        const rest = SchemaAST.mapOrSame(ast.rest, walk)
        if (elements === ast.elements && rest === ast.rest) return remember(ast, ast)
        bodyFree = new SchemaAST.Arrays(ast.isMutable, elements, rest, ast.annotations, ast.checks, undefined, undefined, ast.encodingChecks)
        break
      }
      case "Union": {
        const hasUndefined = ast.types.some((member) => isWireUndefined(member, new Set()))
        const remaining = hasUndefined ? ast.types.filter((member) => !isWireUndefined(member, new Set())) : ast.types
        const walked = SchemaAST.mapOrSame(remaining, walk)
        if (!hasUndefined && walked === ast.types) return remember(ast, ast)
        if (walked.length === 0) {
          bodyFree = new SchemaAST.Never(ast.annotations, undefined, undefined, undefined)
        } else if (walked.length === 1 && ast.annotations === undefined && ast.checks === undefined && ast.encodingChecks === undefined) {
          return remember(ast, applyContext(walked[0] as SchemaAST.AST, ast.context))
        } else {
          bodyFree = new SchemaAST.Union(walked, ast.options, ast.annotations, ast.checks, undefined, undefined, ast.encodingChecks)
        }
        break
      }
      case "Declaration": {
        const typeParameters = SchemaAST.mapOrSame(ast.typeParameters, walk)
        if (typeParameters === ast.typeParameters) return remember(ast, ast)
        bodyFree = new SchemaAST.Declaration(typeParameters, ast.run, ast.annotations, ast.checks, undefined, undefined, ast.encodingChecks, ast.encodingRun)
        break
      }
      case "TemplateLiteral": {
        const parts = SchemaAST.mapOrSame(ast.parts, walk)
        if (parts === ast.parts) return remember(ast, ast)
        bodyFree = new SchemaAST.TemplateLiteral(parts, ast.annotations, ast.checks, undefined, undefined)
        break
      }
      default:
        return remember(ast, ast)
    }

    bodies.push({ source: ast, bodyFree })
    return remember(ast, applyContext(bodyFree, ast.context))
  }

  return walk(root)
}

/** Returns a `Schema.Constraint` whose wire AST eliminates `Undefined` branches before JSON Schema export. */
export function wireSchema(schema: Schema.Constraint): Schema.Constraint {
  const nextAst = wireAst(schema.ast)
  return nextAst === schema.ast ? schema : Schema.make(nextAst)
}
