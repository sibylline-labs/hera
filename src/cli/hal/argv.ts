/**
 * Renders a HAL action link's `verb` + `args` as an argv array, never as shell text. The array is
 * handed to a spawn or to the CLI's own router as-is, so no value is ever re-parsed by a shell.
 *
 * - `verb` splits on single spaces into path words (`"yak issue"` → `["yak", "issue"]`).
 * - `_`: an array of operands, placed after the verb words. A dash-led operand is refused: a
 *   parser would read it as a flag.
 * - a string or finite number → `--key=value`; `true` → `--key`; `false` → omitted;
 *   an array of those → the flag repeated per element.
 * - anything else (`null`, an object, a nested array, a bad key) is refused.
 */

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/;

/** Why `halActionArgv` refused an argument. */
export interface HalArgvRefusal {
  readonly reason: "invalid_arg";
  readonly key: string;
  readonly detail: string;
}

type Scalar = string | number | boolean;

function isScalar(value: unknown): value is Scalar {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function refuse(key: string, detail: string): HalArgvRefusal {
  return { reason: "invalid_arg", key, detail };
}

function flagWords(key: string, value: Scalar): readonly string[] {
  if (value === true) return [`--${key}`];
  if (value === false) return [];
  return [`--${key}=${String(value)}`];
}

function operandWords(value: unknown): readonly string[] | HalArgvRefusal {
  const values = Array.isArray(value) ? value : [value];
  const words: string[] = [];
  for (const operand of values) {
    if (typeof operand !== "string" && !(typeof operand === "number" && Number.isFinite(operand))) {
      return refuse("_", "an operand must be a string or a finite number");
    }
    const word = String(operand);
    if (word.startsWith("-")) return refuse("_", `operand ${JSON.stringify(word)} starts with a dash`);
    words.push(word);
  }
  return words;
}

function argWords(key: string, value: unknown): readonly string[] | HalArgvRefusal {
  if (!KEY_PATTERN.test(key)) return refuse(key, "an argument name is letters, digits and dashes");
  const values = Array.isArray(value) ? value : [value];
  const words: string[] = [];
  for (const element of values) {
    if (!isScalar(element)) return refuse(key, "a value must be a string, finite number or boolean");
    words.push(...flagWords(key, element));
  }
  return words;
}

/** The argv for `verb` + `args`, or the first argument it cannot represent. */
export function halActionArgv(
  verb: string,
  args: Readonly<Record<string, unknown>> = {},
): readonly string[] | HalArgvRefusal {
  const operands = Object.hasOwn(args, "_") ? operandWords(args["_"]) : [];
  if (!Array.isArray(operands)) return operands as HalArgvRefusal;
  const flags: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (key === "_") continue;
    const words = argWords(key, value);
    if (!Array.isArray(words)) return words as HalArgvRefusal;
    flags.push(...words);
  }
  return [...verb.split(" "), ...operands, ...flags];
}

/** Whether `halActionArgv` refused. */
export function isHalArgvRefusal(value: readonly string[] | HalArgvRefusal): value is HalArgvRefusal {
  return !Array.isArray(value);
}
