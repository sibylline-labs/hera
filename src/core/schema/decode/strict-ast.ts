/**
 * AST rewriter ensuring zero-field `SchemaAST.Objects` nodes (`Schema.Struct({})`) reject
 * non-objects and excess properties under `*Strict` decoding.
 *
 * Effect compiles an `Objects` node with zero property signatures and zero index signatures
 * to `Predicate.isNotNullish` (matching TypeScript's `{}` type), which skips both record
 * type-checking and `onExcessProperty: "error"`. Injecting an unexported symbol optional
 * `Schema.Never` property signature routes empty structs through Effect's record parser
 * and `["object"]` union candidate index without adding any property to decoded values
 * or union discriminant sentinels.
 */

import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

const STRICT_EMPTY_STRUCT_KEY = Symbol("HeraSchema.StrictEmptyStruct");
const STRICT_EMPTY_STRUCT_PROP = new SchemaAST.PropertySignature(
  STRICT_EMPTY_STRUCT_KEY,
  Schema.optionalKey(Schema.Never).ast,
);

type LeafAst = Exclude<
  SchemaAST.AST,
  | SchemaAST.Objects
  | SchemaAST.Arrays
  | SchemaAST.Union
  | SchemaAST.Declaration
  | SchemaAST.Suspend
>;

function cloneLeafWithEncoding(
  ast: LeafAst,
  encoding: SchemaAST.Encoding | undefined,
): SchemaAST.AST {
  switch (ast._tag) {
    case "Null":
      return new SchemaAST.Null(ast.annotations, ast.checks, encoding, ast.context);
    case "Undefined":
      return new SchemaAST.Undefined(ast.annotations, ast.checks, encoding, ast.context);
    case "Void":
      return new SchemaAST.Void(ast.annotations, ast.checks, encoding, ast.context);
    case "Never":
      return new SchemaAST.Never(ast.annotations, ast.checks, encoding, ast.context);
    case "Unknown":
      return new SchemaAST.Unknown(ast.annotations, ast.checks, encoding, ast.context);
    case "Any":
      return new SchemaAST.Any(ast.annotations, ast.checks, encoding, ast.context);
    case "String":
      return new SchemaAST.String(ast.annotations, ast.checks, encoding, ast.context);
    case "Number":
      return new SchemaAST.Number(ast.annotations, ast.checks, encoding, ast.context);
    case "Boolean":
      return new SchemaAST.Boolean(ast.annotations, ast.checks, encoding, ast.context);
    case "BigInt":
      return new SchemaAST.BigInt(ast.annotations, ast.checks, encoding, ast.context);
    case "Symbol":
      return new SchemaAST.Symbol(ast.annotations, ast.checks, encoding, ast.context);
    case "ObjectKeyword":
      return new SchemaAST.ObjectKeyword(ast.annotations, ast.checks, encoding, ast.context);
    case "Literal":
      return new SchemaAST.Literal(ast.literal, ast.annotations, ast.checks, encoding, ast.context);
    case "UniqueSymbol":
      return new SchemaAST.UniqueSymbol(
        ast.symbol,
        ast.annotations,
        ast.checks,
        encoding,
        ast.context,
      );
    case "Enum":
      return new SchemaAST.Enum(ast.enums, ast.annotations, ast.checks, encoding, ast.context);
    case "TemplateLiteral":
      return new SchemaAST.TemplateLiteral(
        ast.parts,
        ast.annotations,
        ast.checks,
        encoding,
        ast.context,
      );
  }
}

function mapEncoding(
  encoding: SchemaAST.Encoding | undefined,
  walk: (ast: SchemaAST.AST) => SchemaAST.AST,
): SchemaAST.Encoding | undefined {
  if (encoding === undefined) {
    return undefined;
  }
  return SchemaAST.mapOrSame(encoding, (link) => {
    const nextTo = walk(link.to);
    return nextTo === link.to ? link : new SchemaAST.Link(nextTo, link.transformation);
  }) as SchemaAST.Encoding;
}

/**
 * Recursively rewrites zero-field `SchemaAST.Objects` nodes so strict decoding enforces
 * plain-object-with-no-keys semantics at root and at every nested depth.
 */
export function strictifyAst(root: SchemaAST.AST): SchemaAST.AST {
  const seen = new WeakMap<SchemaAST.AST, SchemaAST.AST>();

  const walk = (ast: SchemaAST.AST): SchemaAST.AST => {
    const cached = seen.get(ast);
    if (cached !== undefined) {
      return cached;
    }

    if (ast._tag === "Suspend") {
      let resolved: SchemaAST.AST | undefined;
      const thunk = () => (resolved ??= walk(ast.thunk()));
      const placeholder = new SchemaAST.Suspend(
        thunk,
        ast.annotations,
        undefined,
        undefined,
        ast.context,
      );
      seen.set(ast, placeholder);
      if (ast.encoding === undefined) {
        return placeholder;
      }
      const nextEncoding = mapEncoding(ast.encoding, walk);
      const suspended = new SchemaAST.Suspend(
        thunk,
        ast.annotations,
        undefined,
        nextEncoding,
        ast.context,
      );
      seen.set(ast, suspended);
      return suspended;
    }

    const nextEncoding = mapEncoding(ast.encoding, walk);
    let out: SchemaAST.AST;

    switch (ast._tag) {
      case "Objects": {
        if (ast.propertySignatures.length === 0 && ast.indexSignatures.length === 0) {
          out = new SchemaAST.Objects(
            [STRICT_EMPTY_STRUCT_PROP],
            [],
            ast.annotations,
            ast.checks,
            nextEncoding,
            ast.context,
            ast.encodingChecks,
          );
        } else {
          const props = SchemaAST.mapOrSame(ast.propertySignatures, (ps) => {
            const nextType = walk(ps.type);
            return nextType === ps.type ? ps : new SchemaAST.PropertySignature(ps.name, nextType);
          });
          const indexes = SchemaAST.mapOrSame(ast.indexSignatures, (is) => {
            const nextParam = walk(is.parameter);
            const nextType = walk(is.type);
            return nextParam === is.parameter && nextType === is.type
              ? is
              : new SchemaAST.IndexSignature(nextParam, nextType);
          });
          out =
            props === ast.propertySignatures &&
            indexes === ast.indexSignatures &&
            nextEncoding === ast.encoding
              ? ast
              : new SchemaAST.Objects(
                  props,
                  indexes,
                  ast.annotations,
                  ast.checks,
                  nextEncoding,
                  ast.context,
                  ast.encodingChecks,
                );
        }
        break;
      }

      case "Arrays": {
        const elements = SchemaAST.mapOrSame(ast.elements, walk);
        const rest = SchemaAST.mapOrSame(ast.rest, walk);
        out =
          elements === ast.elements && rest === ast.rest && nextEncoding === ast.encoding
            ? ast
            : new SchemaAST.Arrays(
                ast.isMutable,
                elements,
                rest,
                ast.annotations,
                ast.checks,
                nextEncoding,
                ast.context,
                ast.encodingChecks,
              );
        break;
      }

      case "Union": {
        const types = SchemaAST.mapOrSame(ast.types, walk);
        out =
          types === ast.types && nextEncoding === ast.encoding
            ? ast
            : new SchemaAST.Union(
                types,
                ast.options,
                ast.annotations,
                ast.checks,
                nextEncoding,
                ast.context,
                ast.encodingChecks,
              );
        break;
      }

      case "Declaration": {
        const typeParameters = SchemaAST.mapOrSame(ast.typeParameters, walk);
        out =
          typeParameters === ast.typeParameters && nextEncoding === ast.encoding
            ? ast
            : new SchemaAST.Declaration(
                typeParameters,
                ast.run,
                ast.annotations,
                ast.checks,
                nextEncoding,
                ast.context,
                ast.encodingChecks,
                ast.encodingRun,
              );
        break;
      }

      default: {
        out = nextEncoding === ast.encoding ? ast : cloneLeafWithEncoding(ast, nextEncoding);
        break;
      }
    }

    seen.set(ast, out);
    return out;
  };

  return walk(root);
}

/**
 * Returns a strict-ready `Schema` where every zero-field `Objects` AST node (`Schema.Struct({})`)
 * accepts only an empty plain object `{}` and rejects non-objects and excess keys.
 */
export function strictSchema<S extends Schema.Top>(schema: S): S {
  const nextAst = strictifyAst(schema.ast);
  return nextAst === schema.ast ? schema : Schema.make<S>(nextAst);
}
