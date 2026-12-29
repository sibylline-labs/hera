export interface SqlStatement {
  readonly text: string;
  /** Count of `?` placeholders, so a flat binding list can be handed out in order. */
  readonly placeholders: number;
}

const CLOSERS: Readonly<Record<string, string>> = {
  "'": "'",
  '"': '"',
  "`": "`",
  "[": "]",
};

/** Index just past the quoted run or comment opening at `i`, or `undefined` when none opens there. */
function skipQuotedOrComment(sql: string, i: number): number | undefined {
  const ch = sql[i]!;
  if (ch === "-" && sql[i + 1] === "-") {
    const end = sql.indexOf("\n", i);
    return end === -1 ? sql.length : end + 1;
  }
  if (ch === "/" && sql[i + 1] === "*") {
    const end = sql.indexOf("*/", i + 2);
    return end === -1 ? sql.length : end + 2;
  }
  const closer = CLOSERS[ch];
  if (closer === undefined) {
    return undefined;
  }
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === closer) {
      if (closer !== "]" && sql[j + 1] === closer) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return sql.length;
}

const WORD = /[A-Za-z_]/;

/**
 * Splits one `exec` string into its statements, as workerd's `sql.exec` runs them. A `;` ends a statement
 * only outside quotes, comments and a `CREATE TRIGGER ... BEGIN ... END` body.
 */
export function splitSqlStatements(sql: string): ReadonlyArray<SqlStatement> {
  const out: Array<SqlStatement> = [];
  let start = 0;
  let placeholders = 0;
  let caseDepth = 0;
  let inTriggerBody = false;
  const isTrigger = (from: number, to: number): boolean =>
    /^\s*create\s+(temp(orary)?\s+)?trigger\b/i.test(sql.slice(from, to));
  const flush = (end: number): void => {
    const text = sql.slice(start, end).trim();
    if (text.length > 0) {
      out.push({ text, placeholders });
    }
    placeholders = 0;
    start = end + 1;
  };

  let i = 0;
  while (i < sql.length) {
    const skipped = skipQuotedOrComment(sql, i);
    if (skipped !== undefined) {
      i = skipped;
      continue;
    }
    const ch = sql[i]!;
    if (ch === "?") {
      placeholders += 1;
    } else if (WORD.test(ch) && !WORD.test(sql[i - 1] ?? " ")) {
      let j = i;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j]!)) {
        j += 1;
      }
      const word = sql.slice(i, j).toUpperCase();
      if (word === "BEGIN" && isTrigger(start, i)) {
        inTriggerBody = true;
      } else if (inTriggerBody && word === "CASE") {
        caseDepth += 1;
      } else if (inTriggerBody && word === "END") {
        if (caseDepth > 0) {
          caseDepth -= 1;
        } else {
          inTriggerBody = false;
        }
      }
      i = j;
      continue;
    } else if (ch === ";" && !inTriggerBody) {
      flush(i);
    }
    i += 1;
  }
  flush(sql.length);
  return out;
}
