## General Coding Principles

- **Finish replacements.** Across every repository, a migration is complete
  only when the old implementation is no longer present. Check the current
  approved requirement before copying nearby code. Move affected callers to
  one implementation. Delete retired paths, including disabled, commented-out
  or renamed copies, flags, obsolete tests, settings and misleading examples.
  Git preserves history. Keep required safety tests and only compatibility
  that a current contract requires. Test the replacement through its callers,
  including failure paths. Track any unfinished cross-repository removal
  explicitly and leave unrelated clean-up outside the change.

- **KISS** — Favour simplicity. When choosing between two approaches, prefer the
  one with fewer moving parts and less indirection, even if it requires a few
  more lines of code. Before picking a rung, read the code the change touches —
  its callers, the helpers it could reuse and the tests that cover it: be lazy
  about the solution, never about the reading. Work down the
  **smallest-change-first ladder** and stop at the first rung that solves the
  problem: skip what is not needed, reuse what the codebase has, use the
  standard library, use a native platform feature, use a dependency already
  installed, write one line, and only then write new code. The floor is never
  cut: input validation at a trust boundary, error handling that prevents data
  loss, security, accessibility, and whatever the issue explicitly asks for all
  stay in — see **Secure Coding Principles** and **Never Fail Silently — Fail
  Loud** below. Mark each deliberate corner cut with exactly one comment line
  opening with `// SIMPLE-ON-PURPOSE:` — the ceiling first, then the condition
  that lifts it after `upgrade when` — so `grep -r SIMPLE-ON-PURPOSE` lists
  every cut:
  `// SIMPLE-ON-PURPOSE: linear scan, fine to 10,000 rows — upgrade when a table exceeds 10,000 rows`.
- **DRY: one owner per rule.** Every business rule (a formula, a limit, an
  eligibility or affordability check) is computed by exactly one function, and
  every caller uses it: the main path, previews, reports, the API and the UI.
  Never restate a rule because the owner is private or lives where you cannot
  call it: export it or move it to a shared module, and switch the old callers
  to it. A test that proves two copies agree does not replace having one
  copy, because every change still has to land twice. Duplicated text is not
  duplicated knowledge: extract only what every copy would need the same edit
  for if the rule changed.
- **Replacing a rule deletes the old one.** When an issue changes a rule, the
  new rule replaces the old one in the same PR. Do not keep the old rule as a
  fallback, and do not combine the two (`min`, `max`, "whichever is
  stricter") unless the issue says so in the owner's words. Keeping both is
  how a fix goes out working in one path and blocked by the leftover rule in
  another. Example: a spending limit changed from "funds less a cushion" to
  "buying power less a reserve" was added beside the old limit and the
  smaller of the two was taken, so the balance screen showed the new figure
  while every order was refused against the old one.
- **Name the owner.** A PR that changes a rule names the function that owns
  it and lists every call site moved to it in the Test Plan. Its tests check
  that every path (for example the order path and the display) gives the same
  answer for the same inputs. An issue that asks for a rule change names the
  owner, or asks the PR to establish one.
- **Consumers and displays serve the decision value.** Every real consumer of
  a business rule (the decision path, a preview, a display, a report, an
  export, the API) reads its value from the rule's owner; a display never
  recomputes, re-rounds or re-derives the figure the decision used. The
  rule's tests assert deterministic expected values worked out independently
  of the owner (a literal or a hand-built fixture, never the owner's own
  output), and a parity test drives each affected production entry point with
  the same inputs and asserts each gives that same value; parity checks the
  wiring and never licenses a second copy. Name the rule with the contract
  identifiers and invariants the repository already has (`INTENT.md`, a named
  invariant, a stable rule or test name); no repository needs a new contract
  registry for this. Changing the rule on purpose is a contract change and
  follows the target repository's own approval requirements, such as the
  owner sign-off its `INTENT.md` asks for (Issue #5694).
- **Change every copy of a twinned rule** — Before changing a rule, gate,
  matcher or check, search for text that declares a second copy of it
  ("mirrors", "runs the same gate as", "shared copy of", "both carry") and for
  its function or rule name. By default, make one call the other (see
  **DRY: one owner per rule**). Only where a copy cannot call the owner, such as a prompt
  restating code or a second language, change every copy in the same PR and
  add a test that fails when they disagree. The Test Plan names the copies found, or says none was found. In
  the Vibe Coder repository, `CODING-STANDARDS.md` and this guidelines template
  (`prompts/coding_guidelines/prompt.md`) are one such pair, and the worker's
  completion-phase PR-summary gates and `deno task pr-summary-check` are
  another.
- **Boy Scout Rule** — Leave the lines you change cleaner than you found
  them, and never beyond them: tidying code the change does not touch is
  the scope creep **Stay in scope** rules out.
- **Prefer smaller files** — Favour many smaller, focused source files over
  large monolithic ones.
- **Use Australian English** — Apply to all code, comments, and documentation
  (colour, behaviour, organisation, favour, metre, centre).

