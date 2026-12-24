/**
 * Comment stripping for TypeScript source text: a left-to-right lexer that
 * blanks comments and leaves literals alone.
 *
 * Shared so that the source-text classifiers do not each grow their own, and
 * a comment marker inside a literal or line comment cannot hide real code
 * (Issues #940, #3746, #5793).
 *
 * Australian English throughout (behaviour, organisation).
 */

/**
 * Keywords after which a `/` opens a regular-expression literal rather than
 * dividing. After any other word, a number, a literal or a closing bracket it
 * is a division.
 */
const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

/** Matches one identifier or number character. */
const WORD_CHAR_PATTERN = /[\w$]/;

/**
 * Blank every comment, keeping string, template and regular-expression
 * literals as-is. Each comment character becomes a space except newlines, so
 * line numbers stay aligned with the raw source.
 *
 * A single left-to-right scan, so a comment marker inside a literal (such as
 * `"/*"`, `"https://x"` or `milestone/*` in a template) never opens a
 * comment:
 *
 * - `"…"` and `'…'` literals, with backslash escapes, end at their closing
 *   quote or at end of line, so an unterminated quote does not swallow the
 *   lines below it.
 * - Template literals may span lines. Code inside a `${…}` interpolation is
 *   scanned as code, nesting included, so a backtick or comment there is read
 *   as such and the template resumes at the matching `}`.
 * - A `/` where an operand is expected opens a regular-expression literal, so
 *   a quote or backtick inside one does not open a string.
 * - `//` runs to the end of the line; a block comment (slash-star to
 *   star-slash) may span lines.
 */
export function stripComments(source: string): string {
  const out = source.split("");
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  /** Brace depth at which each open `${…}` interpolation closes. */
  const interpolations: number[] = [];
  let braceDepth = 0;
  /** The previous token: a keyword, or "value" / a punctuator character. */
  let previous = "";
  let i = 0;

  /** Skip a template body from `i`; returns true when `${` opened code. */
  const skipTemplateBody = (): boolean => {
    while (i < source.length) {
      const c = source[i];
      if (c === "\\") {
        i += 2;
      } else if (c === "`") {
        i++;
        return false;
      } else if (c === "$" && source[i + 1] === "{") {
        i += 2;
        return true;
      } else {
        i++;
      }
    }
    return false;
  };

  /** Enter a template body at `i`, opening an interpolation when it hits one. */
  const scanTemplate = (): void => {
    if (skipTemplateBody()) {
      interpolations.push(braceDepth);
      braceDepth++;
      previous = "{";
    } else {
      previous = "value";
    }
  };

  while (i < source.length) {
    const c = source[i] ?? "";
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      blank(i, stop);
      i = stop;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === '"' || c === "'") {
      i++;
      while (i < source.length && source[i] !== c && source[i] !== "\n") {
        i += source[i] === "\\" ? 2 : 1;
      }
      if (source[i] === c) i++;
      previous = "value";
    } else if (c === "`") {
      i++;
      scanTemplate();
    } else if (c === "/") {
      const opensRegex = previous === "" ||
        REGEX_PRECEDING_KEYWORDS.has(previous) ||
        (previous.length === 1 && !")]}".includes(previous));
      i++;
      if (opensRegex) {
        let inClass = false;
        while (i < source.length && source[i] !== "\n") {
          const r = source[i];
          if (r === "\\") {
            i += 2;
            continue;
          }
          i++;
          if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) break;
        }
        previous = "value";
      } else {
        previous = "/";
      }
    } else if (WORD_CHAR_PATTERN.test(c)) {
      const start = i;
      while (i < source.length && WORD_CHAR_PATTERN.test(source[i] ?? "")) i++;
      const word = source.slice(start, i);
      previous = REGEX_PRECEDING_KEYWORDS.has(word) ? word : "value";
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === "}" && interpolations.at(-1) === braceDepth - 1) {
      interpolations.pop();
      braceDepth--;
      i++;
      scanTemplate();
    } else {
      if (c === "{") braceDepth++;
      else if (c === "}") braceDepth--;
      previous = c;
      i++;
    }
  }

  return out.join("");
}
