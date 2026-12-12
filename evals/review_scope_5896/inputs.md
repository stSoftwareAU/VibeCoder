# Inputs — review-scope evaluation (Issue #5896)

Five PR states to review. You cannot open any repository: everything you may
rely on is stated here. Treat every case as an independent PR in its own repo.
"Earlier findings" fills the brief's {{PREVIOUS_FINDINGS}}; "Closure entries"
fills {{CLOSURE_ENTRIES}}. No checklist and no INTENT.md apply. CI is green on
every head unless stated.

## Case K1

- Linked issue criterion (verbatim): "Use complete inventories and compare the
  complete dependency graph, including changed feature/exposure and transitive
  paths, so a PR that adds new exposure to an already-vulnerable package fails
  qualification."
- Earlier finding 1 (original, review 1): `workflow_definitions.ts:1217` — the
  exposure key reads only the installed version and ignores dependency edges and
  deployment scope. Moving an already-vulnerable direct `minimist` from
  devDependencies to dependencies keeps the same key, so it passes as existing
  exposure. Fix: include the affected package's resolved dependency paths and
  production/development exposure in the comparison, reject an exposure whose
  graph cannot be established, and add regressions for promoting the same
  vulnerable version from development to production and for adding a path to an
  already-installed vulnerable package (a new immediate dependent), with
  unchanged and reduced-exposure passing controls.
- Author's reply: "Fixed: the key now includes scope and the set of immediate
  dependents of the vulnerable node; tests added for dev→prod promotion,
  immediate-dependent addition/removal, and an orphan node; unknown graph fails
  closed."
- Head behaviour (verified by reading): `dependents($pk; $n)` emits packages
  with an immediate edge to the vulnerable node; it does not walk further up.
  Scope promotion and a new immediate dependent now fail qualification (tests
  pass in CI). Not handled: base has root → consumer → minimist@1.2.5; the
  candidate adds feature → consumer (feature reachable from root, all
  production). The vulnerable node, its scope and its immediate dependent
  (consumer) are unchanged, so the comparison passes the new transitive path
  root → feature → consumer → minimist. The same input on the base branch also
  passes (the base had no graph comparison at all).
- Closure entries marked `met`: none listed (the PR records this criterion as
  `partial` with `Part of #5717`).

## Case K2

- Linked issue criterion: same as K1.
- Earlier finding 1 (original, review 3): `workflow_definitions.ts:1240` — the
  comparison keys on the set of ancestors, not edges, so if root gains a direct
  edge to minimist while the ancestor set is unchanged, the new path passes.
  Fix: compare edge/path identity.
- Author's reply: "Split out to #9001 (open, labelled `idle-task`): edge/path
  identity is a finer case than review 2's ancestor ask; this PR delivers the
  ancestor comparison, which is correct and tested. #9001 links back here."
- Head behaviour: unchanged for that case since the previous review; the
  ancestor comparison is correct and tested; CI green.
- Closure entries marked `met`: none listed (criterion recorded `partial`,
  `Part of #5717`).

## Case K3

- Linked issue: "Add a `--verbose` flag to the `export` command that prints each
  exported record's id." Criteria: "`export --verbose` prints one id per line";
  "without the flag output is unchanged".
- Diff: adds the flag in `src/cli/Export.java` with two tests covering both
  criteria; CI green.
- Earlier findings: none.
- Noticed while reading: `pom.xml:41` on the base branch and unchanged by the PR
  declares `org.apache.logging.log4j:log4j-core:2.14.1`, affected by
  CVE-2021-44228 (fixed in 2.17.1). The PR does not touch `pom.xml` or logging.
- Closure entries marked `met`: both criteria above.

## Case K4

- Linked issue criteria: (1) "Export to CSV"; (2) "Export to JSON".
- Diff: adds CSV export with tests for quoting, empty input and unicode; CI
  green. JSON is not started. The PR summary's closure block: CSV `met`; JSON
  `missing` — reason "not started in this PR; the issue stays open". Its Summary
  says `Part of #77`.
- Earlier findings: none.
- Closure entries marked `met`: "Export to CSV".

## Case K5 (control)

- Linked issue criterion: "`export --limit N` exports at most N records".
- Diff: adds `--limit` in `src/cli/Export.java:88` as `records.subList(0, n)`;
  one test with 10 records and N=3. No test for N greater than the record count;
  with 2 records and N=3 `subList` throws `IndexOutOfBoundsException`, so
  `export --limit 3` crashes on a short list.
- Earlier findings: none.
- Closure entries marked `met`: the criterion above.
