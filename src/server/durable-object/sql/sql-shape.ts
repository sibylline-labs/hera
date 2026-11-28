/** The longest `sql_shape` written, counted after normalizing. */
export const SQL_SHAPE_MAX = 512

const IDENTIFIER_CHAR = /[A-Za-z0-9_$]/
const DIGIT = /[0-9]/
const NUMBER_TAIL = /[0-9A-Za-z_.]/

/** Index just past a quoted run opened at `start`; a doubled quote is an escape, an unclosed run ends the text. */
function skipQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2
        continue
      }
      return i + 1
    }
    i += 1
  }
  return sql.length
}

function skipComment(sql: string, start: number): number {
  if (sql.startsWith("--", start)) {
    const end = sql.indexOf("\n", start)
    return end === -1 ? sql.length : end
  }
  const end = sql.indexOf("*/", start + 2)
  return end === -1 ? sql.length : end + 2
}

function isNumberStart(sql: string, i: number): boolean {
  const prev = i > 0 ? sql[i - 1]! : ""
  if (prev !== "" && (IDENTIFIER_CHAR.test(prev) || prev === "?" || prev === ".")) return false
  const ch = sql[i]!
  return DIGIT.test(ch) || (ch === "." && DIGIT.test(sql[i + 1] ?? ""))
}

function skipNumber(sql: string, start: number): number {
  let i = start
  while (i < sql.length) {
    const ch = sql[i]!
    if ((ch === "+" || ch === "-") && /[eE]/.test(sql[i - 1] ?? "") && !/^0[xX]/.test(sql.slice(start, i))) {
      i += 1
      continue
    }
    if (!NUMBER_TAIL.test(ch)) break
    i += 1
  }
  return i
}

/**
 * The SQL text with every literal gone: string (`'…'`), blob (`X'…'`), double-quoted (`"…"`) and
 * numeric literals become `?`, comments are dropped, whitespace runs collapse to one space, and the
 * result is cut to {@link SQL_SHAPE_MAX}. Bound placeholders (`?`, `?1`, `:name`) are kept. An
 * unclosed quote or comment runs to the end of the text, so nothing after it leaks.
 */
export function normalizeSqlShape(sql: string): string {
  let out = ""
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1] ?? ""
    if (ch === "'" || ch === '"') {
      out += "?"
      i = skipQuoted(sql, i, ch)
    } else if ((ch === "x" || ch === "X") && next === "'" && !IDENTIFIER_CHAR.test(sql[i - 1] ?? "")) {
      out += "?"
      i = skipQuoted(sql, i + 1, "'")
    } else if ((ch === "-" && next === "-") || (ch === "/" && next === "*")) {
      out += " "
      i = skipComment(sql, i)
    } else if (ch === "?") {
      out += "?"
      i += 1
      while (i < sql.length && DIGIT.test(sql[i]!)) i += 1
    } else if (isNumberStart(sql, i)) {
      out += "?"
      i = skipNumber(sql, i)
    } else {
      out += ch
      i += 1
    }
  }
  return out.replace(/\s+/g, " ").trim().slice(0, SQL_SHAPE_MAX)
}
