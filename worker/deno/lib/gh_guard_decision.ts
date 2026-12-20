/**
 * Decision logic for the agent-side `gh` guard (Issue #3643).
 *
 * The worker's egress controls — the per-run write-repo allowlist
 * (`write_repo_allowlist.ts`) and the worker label guard
 * (`worker_label_guard.ts`) — enforce inside the worker's own Deno process,
 * at `runGhCommandRaw`. The party those controls name as the injected one is
 * the **agent subprocess**, which runs unrestricted Bash with an inherited
 * `GH_TOKEN`; its own `gh` calls never traverse `runGhCommandRaw`, so neither
 * control saw them.
 *
 * This module is the single decision the `gh` shim (`gh_guard_shim.ts`)
 * re-enters for every agent `gh` invocation, before the real binary runs. It
 * is pure — the caller supplies the run's allowlist state — so it can be
 * evaluated in a short-lived child process with no permissions at all.
 *
 * Six checks, in order:
 *   1. **Reserved workflow labels.** A *mutation* that adds `top-priority`,
 *      `work-on`, `question`, … is refused. The check is a denylist of the
 *      reserved names (`WORKER_FORBIDDEN_LABEL_LITERALS`), not the worker's
 *      positive allowlist, because the agent's legitimate label surface is
 *      genuinely wider than the worker's enumerable call sites (the scan
 *      templates file findings with content labels such as `confidence:high`).
 *      Reads (`gh issue list --label work-on`) are untouched.
 *   2. **Recognised root command** (Issue #3866). The guard classifies the
 *      *pre-expansion* argv, but the real binary expands a config alias
 *      (`~/.config/gh/config.yml`) or hands an unknown name to an extension —
 *      whatever the alias names is a write the guard never saw. A root the
 *      guard does not recognise as a genuine `gh` command is therefore
 *      refused rather than classified as a read.
 *   3. **Local `gh` state** (Issue #187). `gh auth login|switch|setup-git`,
 *      `gh config set`, `gh alias set` and `gh extension install` rewrite the
 *      pinned `GH_CONFIG_DIR` rather than anything on GitHub, so the mutation
 *      classifier reported no mutation and they passed as reads. They are
 *      refused unconditionally — see `gh_local_state_guard.ts`.
 *   4. **Credential disclosure** (Issue #1371). `gh auth token` and
 *      `gh auth status --show-token` change nothing, so they passed as
 *      reads — but they print the run's GitHub token, and an agent holding
 *      it can call the REST API directly, where none of the above applies.
 *      Refused unconditionally — see `gh_credential_disclosure_guard.ts`.
 *   5. **PR base change** (Issue #3433). `gh pr edit --base` and the REST
 *      `PATCH`/`POST …/pulls/N` with `base` are refused unconditionally (alongside
 *      the PR-lifecycle refusal): moving a milestone PR to the default branch
 *      skips the milestone's final review.
 *   6. **Write-repo allowlist.** Mirrors `enforceGhWriteAllowlist`: inert
 *      until the run seeds an allowlist, a no-op for reads and for cwd-repo
 *      writes with no explicit repo, and a refusal for a mutation that
 *      explicitly names an off-allowlist repo.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  classifyGhMutation,
  type MutationInfo,
} from "./audit_mutation_classifier.ts";
import { normaliseGhArgs } from "./gh_flag_parser.ts";
import { WORKER_FORBIDDEN_LABEL_LITERALS } from "./worker_label_guard.ts";
import { RESERVED_LABELS } from "./config_defaults.ts";
import {
  classifyIssueLifecycle,
  ISSUE_LIFECYCLE_VERBS,
} from "./gh_issue_lifecycle.ts";
import { classifyPrLifecycle, PR_LIFECYCLE_VERBS } from "./gh_pr_lifecycle.ts";
import { canonicaliseGhArgs } from "./gh_argv_canonical.ts";
import { classifyPrBaseChange } from "./pr_base_change_guard.ts";
import { classifyGhCredentialDisclosure } from "./gh_credential_disclosure_guard.ts";
import { classifyGhLocalStateChange } from "./gh_local_state_guard.ts";
import type { ClaimedIssue } from "./claimed_issue_guard.ts";
import type { BodyFileReader } from "./gh_body_redaction.ts";

/** The current run's egress state, as passed to the guard child process. */
export interface GhGuardContext {
  /** Whether the run seeded a write-repo allowlist (inert when false). */
  active: boolean;
  /** `owner/repo` slugs the run may write to. */
  allowedRepos: readonly string[];
  /**
   * The issue this run claimed, when it seeded one (Issue #222).
   *
   * Present → issue-lifecycle verbs (`close`, `reopen`, `delete`, …) are
   * refused for every issue in the claimed repo unless the verb is on
   * {@link ClaimedIssue.allowedVerbs}. Absent → inert, exactly as before.
   */
  claimedIssue?: ClaimedIssue;
  /**
   * Filesystem reader for a `--input <file>` body (Issue #91). Injected rather
   * than called directly so this module stays pure — it can run in a child
   * process with no `--allow-read`, and a caller with no reader (the safe
   * default) simply fails closed on every unreadable body, matching #90.
   * `gh_guard_cli.ts` supplies `denoBodyFileReader`.
   */
  readBodyFile?: BodyFileReader;
}

/** Which control refused the command — matches the worker's log markers. */
export type GhGuardMarker =
  | "WRITE_REPO_BLOCKED"
  | "WRITE_TARGET_UNDETERMINABLE"
  | "WORKER_LABEL_REFUSED"
  | "GH_BODY_UNREADABLE"
  | "GH_UNKNOWN_COMMAND"
  | "GH_LOCAL_STATE_REFUSED"
  | "GH_CREDENTIAL_DISCLOSURE_REFUSED"
  | "ISSUE_LIFECYCLE_REFUSED"
  | "PR_LIFECYCLE_REFUSED"
  | "PR_BASE_CHANGE_REFUSED";

/** The guard's verdict for one `gh` argument vector. */
export interface GhGuardDecision {
  /** Whether the command may proceed to the real `gh` binary. */
  allowed: boolean;
  /** Which control refused it, when refused. */
  marker?: GhGuardMarker;
  /** Log-ready explanation of the refusal. */
  reason?: string;
}

/**
 * Root commands the real `gh` binary implements itself (Issue #3866).
 *
 * `gh` only expands a config alias, or dispatches to an extension, for a name
 * that is *not* one of these — a core command cannot be shadowed. So an
 * argument vector whose root is absent from this set is precisely the case the
 * argv-only guard cannot classify: the write it performs is named somewhere
 * the guard never reads. Such a call is refused, not waved through as a read.
 *
 * Taken from `gh --help` (core, Actions, additional commands and help topics)
 * plus `gh`'s own built-in command aliases (`cs`, `ext`, `at`, …). A genuinely
 * new upstream command is refused until it is listed here — the fail-closed
 * direction, and the refusal says exactly what to do.
 */
export const GH_KNOWN_ROOT_COMMANDS: ReadonlySet<string> = new Set([
  // Core
  "auth",
  "browse",
  "codespace",
  "cs",
  "discussion",
  "gist",
  "issue",
  "org",
  "pr",
  "project",
  "release",
  "repo",
  "skill",
  "skills",
  // GitHub Actions
  "cache",
  "run",
  "workflow",
  // Additional
  "agent-task",
  "agent-tasks",
  "alias",
  "api",
  "attestation",
  "at",
  "completion",
  "config",
  "copilot",
  "extension",
  "extensions",
  "ext",
  "gpg-key",
  "label",
  "licenses",
  "preview",
  "ruleset",
  "search",
  "secret",
  "ssh-key",
  "status",
  "variable",
  // Help topics and the built-in help/version verbs
  "accessibility",
  "actions",
  "environment",
  "exit-codes",
  "formatting",
  "help",
  "mintty",
  "reference",
  "telemetry",
  "version",
]);

/**
 * The root command of a `gh` argument vector, if it names one.
 *
 * Mirrors the classifier's own reading: the first argument that is not a flag.
 * `undefined` for `gh`, `gh --version` and friends, which name no command.
 *
 * @param args - Arguments passed to the `gh` binary.
 * @returns The root command token, or undefined when none is present.
 */
export function ghRootCommand(
  args: readonly string[],
): string | undefined {
  let i = 0;
  while (args[i]?.startsWith("-")) i++;
  return args[i];
}

/** Flags whose value is one or more comma-separated label names. */
const LABEL_FLAGS: ReadonlySet<string> = new Set([
  "--add-label",
  "--label",
  "-l",
]);

/** `gh api` field flags whose value may carry `labels[]=<name>`. */
const FIELD_FLAGS: ReadonlySet<string> = new Set([
  "-f",
  "-F",
  "--field",
  "--raw-field",
]);

/**
 * The subset of field flags whose `@`-prefixed value `gh` reads from a file
 * (`@-` from stdin) — verified against gh 2.97.0 (Issue #93). `-f`/
 * `--raw-field` add a static string and never expand `@`, so a literal
 * `@name` there is a real label name, not a file.
 */
const FIELD_FILE_FLAGS: ReadonlySet<string> = new Set(["-F", "--field"]);

/**
 * Normalise a label name for reserved-label comparison (Issue #195).
 *
 * Trims leading/trailing whitespace then lower-cases. `String.prototype.trim()`
 * already folds ASCII whitespace (space, tab, newline, CR) and Unicode Zs
 * characters (NBSP and friends). This helper also strips the zero-width space
 * (`U+200B`), which `trim()` does not treat as whitespace. Folding more than
 * GitHub's REST API is safe for a denylist: it can only cause a false refusal
 * of a weird-but-legitimate label, never a bypass. Both the argv path
 * ({@link splitLabels} / {@link FORBIDDEN_LABELS} comparison) and the JSON
 * `--input` path ({@link scanBodyForForbiddenLabel}) go through this helper so
 * the two cannot drift.
 */
function normaliseLabelName(name: string): string {
  return name.replaceAll("\u200B", "").trim().toLowerCase();
}

/**
 * Reserved workflow labels the agent subprocess may not apply, normalised for
 * case-insensitive matching.
 *
 * The UNION of two lists, deliberately, because each holds something the other
 * does not (Issue #1422):
 *
 * - `RESERVED_LABELS` (`config_defaults.ts`) is the canonical set the worker
 *   may never self-apply. It is mostly computed from `LABEL_DEFAULTS`, so a
 *   label renamed there stays covered here with no second edit.
 * - `WORKER_FORBIDDEN_LABEL_LITERALS` (`worker_label_guard.ts`) carries
 *   `best-model`, which is NOT in `RESERVED_LABELS`. Deriving from the
 *   canonical set alone — the obvious reading of this defect — would have
 *   silently DROPPED that label from the agent denylist while appearing to
 *   strengthen it.
 *
 * The defect was not one stale list. It was two hand-maintained lists that had
 * drifted in both directions, with only the shorter one reaching the agent
 * guard: `claude`, `help wanted`, `failed`, `failed-once`,
 * `needs-clarification`, `needs-human`, `grill-me` and
 * `needs-failure-detection-repair` were all reserved and none were enforced
 * here. `failed` and `needs-human` gate the fleet's own escalation, so an
 * agent able to apply them could park an unrelated issue out of discovery,
 * and `label_security.ts` could not strip them — it trusts the identity the
 * agent subprocess authenticates as.
 *
 * `label_denylist_union_test.ts` asserts containment in BOTH directions, so
 * neither list can gain an entry this guard misses.
 */
const FORBIDDEN_LABELS: ReadonlySet<string> = new Set(
  [...RESERVED_LABELS, ...WORKER_FORBIDDEN_LABEL_LITERALS].map((l) =>
    normaliseLabelName(l)
  ),
);

/**
 * Split a comma-separated label value into trimmed, non-empty names.
 *
 * Empties (including all-whitespace tokens) are dropped — argv's historical
 * behaviour. The JSON `--input` path must not copy this: a whitespace-only
 * element there is `unreadable` (fail closed). Comparison still uses
 * {@link normaliseLabelName} so the two paths share one normalisation.
 */
function splitLabels(value: string): string[] {
  return value.split(",").map((s) => s.trim()).filter((s) =>
    normaliseLabelName(s).length > 0
  );
}

/**
 * Label names carried by a `gh api` field value such as `labels[]=x`.
 *
 * An `@`-prefixed value on a `-F`/`--field` flag is read from a file by `gh`,
 * so the label names never reach the argv (Issue #93). Emitting the literal
 * `@path` as a label would be worse than emitting nothing — it would look as
 * if the guard inspected the value when it did not — so return no names and
 * let the `unreadableBody` backstop refuse the command. `expandsAtFile` is
 * false for `-f`/`--raw-field`, where `@literal` really is the label name.
 */
function labelsFromField(field: string, expandsAtFile: boolean): string[] {
  const match = field.match(/^labels(?:\[\])?=([\s\S]*)$/);
  if (!match) return [];
  const value = match[1] ?? "";
  if (expandsAtFile && value.startsWith("@")) return [];
  return splitLabels(value);
}

/**
 * Collect every label name named by a `gh` argument vector.
 *
 * Covers the space form (`--add-label x`), the equals form (`--label=x`), the
 * short form (`-l x`), the attached shorthand form (`-lx`, `-l=x` — pflag
 * spellings normalised by {@link normaliseGhArgs}, Issue #3867),
 * comma-separated lists, and `gh api` label fields. Every occurrence
 * contributes, because `--label` is a pflag string *slice*: repeating it
 * accumulates rather than replaces.
 *
 * @param args - Arguments passed to the `gh` binary.
 * @returns Label names in the order they appear.
 */
export function extractLabelValues(rawArgs: readonly string[]): string[] {
  const args = normaliseGhArgs(rawArgs);
  const labels: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;

    if (LABEL_FLAGS.has(token)) {
      // pflag takes the following token as the value whatever it looks like.
      const value = args[i + 1];
      if (value !== undefined) {
        labels.push(...splitLabels(value));
        i++;
      }
      continue;
    }
    if (token.startsWith("--add-label=")) {
      labels.push(...splitLabels(token.slice("--add-label=".length)));
      continue;
    }
    if (token.startsWith("--label=")) {
      labels.push(...splitLabels(token.slice("--label=".length)));
      continue;
    }
    if (FIELD_FLAGS.has(token)) {
      const value = args[i + 1];
      if (value !== undefined) {
        labels.push(...labelsFromField(value, FIELD_FILE_FLAGS.has(token)));
        i++;
      }
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 0 && FIELD_FLAGS.has(token.slice(0, eq))) {
      labels.push(
        ...labelsFromField(
          token.slice(eq + 1),
          FIELD_FILE_FLAGS.has(token.slice(0, eq)),
        ),
      );
    }
  }
  return labels;
}

/**
 * `gh label` verbs whose positional argument is a label NAME (Issue #2518).
 *
 * `clone` is deliberately absent: its positional is a
 * `<source-repository>`, never a label name, and it only creates labels the
 * destination lacks — labels absent from the source "will not be deleted or
 * modified", so it can neither rename nor destroy a reserved label. Comparing
 * a repo slug against the denylist would refuse legitimate clones and protect
 * nothing.
 */
const LABEL_DEFINITION_VERBS: ReadonlySet<string> = new Set([
  "create",
  "edit",
  "delete",
]);

/**
 * Value-taking flags of `gh label create|edit|delete` in separated spelling.
 *
 * Skipping their values is what keeps a *description* that merely mentions a
 * reserved label ( `-d "raise with top-priority"` ) from being read as a
 * definition of one. `-f`/`--force` and `--yes` are boolean and must NOT be
 * listed — skipping a token after them would hide the real positional.
 */
const LABEL_CMD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-c",
  "--color",
  "-d",
  "--description",
  "-R",
  "--repo",
]);

/**
 * Label names a `gh label create|edit|delete` invocation would define, rename
 * to, or destroy (Issue #2518).
 *
 * {@link extractLabelValues} reads flag values only, because that is what
 * `gh issue`/`gh pr` use — but `gh label`'s name is POSITIONAL, so the
 * reserved-label denylist saw an empty list and `gh label delete top-priority`
 * fell through to the write-repo allowlist, which waves a cwd-scoped write
 * through. Deleting or renaming a scheduling label is a strictly worse outcome
 * than the label *application* that denylist was written to stop.
 *
 * Both name-bearing positions are collected: the positional `<name>` and
 * `gh label edit`'s `-n`/`--name` rename target. `normaliseGhArgs` normalises
 * only `R,l,X,f,F`, so the attached `-ntop-priority` / `-n=top-priority`
 * spellings arrive unexpanded and are expanded here rather than by widening
 * that set, which would rewrite unrelated commands (`gh release create -nNotes`).
 * Only index 1 of a shorthand group needs the `-n` treatment: every other
 * shorthand `gh label edit` accepts takes a value, so it would swallow an `n`
 * behind it as part of its own value — exactly as pflag does.
 *
 * @param rawArgs - Arguments passed to the `gh` binary.
 * @returns Candidate label names, in argv order.
 */
function labelDefinitionNames(rawArgs: readonly string[]): string[] {
  const args = normaliseGhArgs(rawArgs);
  let i = 0;
  while (args[i]?.startsWith("-")) i++;
  if (args[i] !== "label") return [];
  i++;
  while (args[i]?.startsWith("-")) i++;
  const verb = args[i];
  if (verb === undefined || !LABEL_DEFINITION_VERBS.has(verb)) return [];

  const names: string[] = [];
  let endOfFlags = false;
  for (let j = i + 1; j < args.length; j++) {
    const token = args[j];
    if (token === undefined) continue;
    if (endOfFlags || !token.startsWith("-") || token === "-") {
      names.push(token);
      continue;
    }
    if (token === "--") {
      endOfFlags = true;
      continue;
    }
    if (token === "-n" || token === "--name") {
      const value = args[j + 1];
      if (value !== undefined) {
        names.push(value);
        j++;
      }
      continue;
    }
    if (token.startsWith("--name=")) {
      names.push(token.slice("--name=".length));
      continue;
    }
    if (token.startsWith("-n") && !token.startsWith("--")) {
      const rest = token.slice(2);
      names.push(rest.startsWith("=") ? rest.slice(1) : rest);
      continue;
    }
    if (LABEL_CMD_VALUE_FLAGS.has(token)) {
      j++;
      continue;
    }
    // An unrecognised flag's separated value may be read as a positional on
    // the next pass. That direction fails closed — a false refusal, never a
    // waved-through definition.
  }
  return names;
}

/** `gh api` label-endpoint body fields that carry a label NAME. */
const LABEL_NAME_FIELDS: ReadonlySet<string> = new Set(["name", "new_name"]);

/**
 * `repos/{owner}/{repo}/labels[/{name}]`, with any origin or leading slash
 * tolerated — the shape `gh api` accepts.
 *
 * Anchored at the end so the issue/PR label *application* sub-resources
 * (`repos/o/r/issues/5/labels`) do not match: those apply a label and are
 * already covered by {@link extractLabelValues}. A leading `/` rather than the
 * string start is accepted so a full URL matches; the cost of that looseness is
 * at worst a false refusal of a path that merely ends this way.
 */
const API_LABEL_ENDPOINT =
  /(?:^|\/)repos\/[^/]+\/[^/]+\/labels(?:\/([^/?#]*))?\/?$/;

/** REST methods that could define, rename or destroy a label definition. */
const API_LABEL_WRITE_METHODS: ReadonlySet<string> = new Set([
  "post",
  "patch",
  "put",
  "delete",
]);

/**
 * Values of the named `gh api` body fields (`-f name=x`, `--field=name=x`).
 *
 * An `@`-prefixed value on a `-F`/`--field` flag is read from a file by `gh`
 * and never reaches the argv, so it is skipped here for the same reason
 * {@link labelsFromField} skips it — the `unreadableBody` backstop refuses that
 * command rather than this scan pretending to have read it.
 *
 * @param rawArgs - Arguments passed to the `gh` binary.
 * @param keys - Field names to collect, lower-case.
 * @returns The matching field values, in argv order.
 */
function apiFieldValuesFor(
  rawArgs: readonly string[],
  keys: ReadonlySet<string>,
): string[] {
  const args = normaliseGhArgs(rawArgs);
  const values: string[] = [];
  const take = (field: string, expandsAtFile: boolean): void => {
    const eq = field.indexOf("=");
    if (eq <= 0) return;
    if (!keys.has(field.slice(0, eq).trim().toLowerCase())) return;
    const value = field.slice(eq + 1);
    if (expandsAtFile && value.startsWith("@")) return;
    values.push(value);
  };
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;
    if (FIELD_FLAGS.has(token)) {
      const value = args[i + 1];
      if (value !== undefined) {
        take(value, FIELD_FILE_FLAGS.has(token));
        i++;
      }
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 0 && FIELD_FLAGS.has(token.slice(0, eq))) {
      take(token.slice(eq + 1), FIELD_FILE_FLAGS.has(token.slice(0, eq)));
    }
  }
  return values;
}

/**
 * Label names a `gh api` call would define, rename to, or destroy (Issue
 * #2518).
 *
 * The REST spelling is the same capability as `gh label delete top-priority`
 * with a different argv, and the guard already treats REST spellings as
 * in-scope elsewhere (`gh api -X PATCH …/issues/N -f state=closed` is refused
 * as a lifecycle change). Closing only the `gh label` route would leave
 * `gh api -X DELETE repos/o/r/labels/top-priority` as a one-line rewrite of the
 * same attack, so both routes share this denylist.
 *
 * Three name-bearing positions: the `{name}` path segment a PATCH or DELETE
 * targets, `name=` on a create, and `new_name=` on a rename. A percent-encoded
 * segment is decoded, and a malformed encoding is compared raw rather than
 * throwing — an undecodable name cannot match the denylist, and the endpoint
 * would not resolve to a reserved label either.
 *
 * @param rawArgs - Arguments passed to the `gh` binary.
 * @param info - Mutation classification for the same argv.
 * @returns Candidate label names, path segment first.
 */
function apiLabelDefinitionNames(
  rawArgs: readonly string[],
  info: MutationInfo,
): string[] {
  if (!info.verb.startsWith("api-")) return [];
  if (!API_LABEL_WRITE_METHODS.has(info.verb.slice("api-".length))) return [];
  const match = (info.target ?? "").match(API_LABEL_ENDPOINT);
  if (!match) return [];

  const names: string[] = [];
  const segment = match[1];
  if (segment !== undefined && segment !== "") {
    try {
      names.push(decodeURIComponent(segment));
    } catch {
      names.push(segment);
    }
  }
  names.push(...apiFieldValuesFor(rawArgs, LABEL_NAME_FIELDS));
  return names;
}

/** Outcome of scanning a `--input` body file for reserved workflow labels. */
type BodyScan =
  | { kind: "clean" }
  | { kind: "forbidden"; label: string }
  | { kind: "unreadable" };

/**
 * Label names from a `["a", {"name":"b"}]` array, or `null` if any element is
 * a shape the extractor does not understand (fail closed on the unknown).
 *
 * A string or `{name}` whose {@link normaliseLabelName} form is empty
 * (all-whitespace, including Unicode whitespace the helper folds) is
 * `null` — fail closed, never silently dropped.
 */
function labelNamesFromArray(arr: readonly unknown[]): string[] | null {
  const names: string[] = [];
  for (const el of arr) {
    if (typeof el === "string") {
      if (normaliseLabelName(el).length === 0) return null;
      names.push(el);
    } else if (
      el !== null && typeof el === "object" &&
      typeof (el as { name?: unknown }).name === "string"
    ) {
      const name = (el as { name: string }).name;
      if (normaliseLabelName(name).length === 0) return null;
      names.push(name);
    } else {
      return null;
    }
  }
  return names;
}

/**
 * Scan a `gh api --input` body for reserved workflow labels (Issues #91, #195).
 *
 * Understands the three shapes GitHub's REST API accepts for labels — the bare
 * array `["a"]`, `{"labels": ["a"]}`, and `{"labels": [{"name":"a"}]}` — plus
 * a body carrying no `labels` field at all (an issue create/edit). Anything
 * else — invalid JSON, a non-object/array top level, a `labels` field that is
 * not an array, an array element that is neither a string nor `{name}`, or a
 * string/`{name}` that normalises to empty — is reported `unreadable` so the
 * caller fails closed, never allowed unscanned.
 *
 * Extracted names are compared via {@link normaliseLabelName} against
 * {@link FORBIDDEN_LABELS} — the same helper the argv path uses
 * (`splitLabels` / denylist lookup). Trim, case-fold, and Unicode whitespace
 * folding therefore cannot drift between the two paths. GitHub's REST/GUI
 * trim label names (cli/cli#11898), so a padded reserved label is a real
 * bypass if this path skips the trim.
 */
function scanBodyForForbiddenLabel(text: string): BodyScan {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { kind: "unreadable" };
  }
  let names: string[] | null;
  if (Array.isArray(doc)) {
    names = labelNamesFromArray(doc);
  } else if (doc !== null && typeof doc === "object") {
    const labels = (doc as { labels?: unknown }).labels;
    if (labels === undefined) {
      names = [];
    } else if (Array.isArray(labels)) {
      names = labelNamesFromArray(labels);
    } else {
      names = null;
    }
  } else {
    return { kind: "unreadable" };
  }
  if (names === null) return { kind: "unreadable" };
  const forbidden = names.find((l) =>
    FORBIDDEN_LABELS.has(normaliseLabelName(l))
  );
  if (forbidden !== undefined) return { kind: "forbidden", label: forbidden };
  return { kind: "clean" };
}

/** The #90 fail-closed refusal for an unscannable REST body. */
function unreadableBodyRefusal(verb: string): GhGuardDecision {
  return {
    allowed: false,
    marker: "GH_BODY_UNREADABLE",
    reason: `Refused ${verb} from the agent subprocess — the request body ` +
      `is supplied by \`--input\` and this guard cannot scan it for reserved ` +
      `workflow labels (stdin, an unreadable path, or a body whose shape it ` +
      `does not understand). Pass the fields inline with \`-f\`/\`--field\`, ` +
      `or supply a readable JSON file.`,
  };
}

/**
 * Labels the agent legitimately applies to an EXISTING issue (Issue #1422).
 *
 * `needs-human` is the hand-off the prompts prescribe verbatim —
 * `prompts/issue/prompt.md:179` gives the exact `gh issue edit … --add-label
 * needs-human` call, and `prompts/coding_guidelines/prompt.md:531` states that
 * call "keeps working". It is also suppression-only: applying it removes the
 * issue from the work pool, so it can only ever cost the applier throughput
 * and never gain them anything (`isSuppressionOnlyLabel`, PR #1321). It is
 * therefore not a privilege escalation and must not be denied outright — doing
 * so removes the agent's only way to say "a human is needed", which has been
 * reported as a regression before.
 *
 * What #1422 actually describes is narrower: the agent applying such a label
 * to an UNRELATED sibling issue in the claimed repo, parking it out of
 * discovery with nothing downstream able to strip it. So the control is
 * scope, not prohibition.
 */
const AGENT_ESCALATION_LABELS: ReadonlySet<string> = new Set(["needs-human"]);

/**
 * Whether this forbidden label is the run's own escalation on its own issue.
 *
 * @returns True when the label may proceed despite being on the denylist.
 */
function isPermittedEscalation(
  label: string,
  args: readonly string[],
  info: MutationInfo,
  ctx: GhGuardContext,
): boolean {
  if (!AGENT_ESCALATION_LABELS.has(normaliseLabelName(label))) return false;

  const claim = ctx.claimedIssue;
  // No claim seeded: the run has no "own issue" to scope to, and this is the
  // behaviour that has always applied. Unchanged.
  if (!claim) return true;

  const attempt = classifyIssueLifecycle(args, info);
  if (!attempt) return true;

  // A different repo is the write-repo allowlist's decision, not this one.
  const targetRepo = attempt.repo ?? claim.repo;
  if (!sameRepo(targetRepo, claim.repo)) return true;

  // No issue number is `gh`'s cwd form; during a coding run the clone is the
  // claimed repo, so it is treated as naming the claim — as the lifecycle
  // guard above already does.
  if (attempt.issueNumber === undefined) return true;
  return attempt.issueNumber === claim.issueNumber;
}

/** Case-insensitive `owner/repo` comparison. */
function sameRepo(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Refuse an issue-lifecycle change in the claimed repo (Issue #222).
 *
 * The implementing agent decides what the *code* should be; it does not decide
 * that an issue is closed, reopened, moved or locked. A run that has seeded a
 * claim therefore refuses those verbs for every issue in its claimed repo —
 * not only the claimed issue, because closing a "duplicate" or reopening a
 * sibling is the same lifecycle call the agent is not making — unless the run
 * explicitly permits the verb (`allowedVerbs`, `edit` by default so the
 * `needs-human` escalation the prompts prescribe keeps working).
 *
 * A command naming a *different* repo is left to the write-repo allowlist,
 * which refuses it already. A command naming no repo is `gh`'s cwd form, and
 * during a coding run the clone is the claimed repo — so it is treated as
 * naming the claim, the fail-closed direction.
 */
function refuseClaimedIssueLifecycle(
  args: readonly string[],
  info: MutationInfo,
  ctx: GhGuardContext,
): GhGuardDecision | undefined {
  const claim = ctx.claimedIssue;
  if (!claim) return undefined;

  const attempt = classifyIssueLifecycle(args, info);
  if (!attempt) return undefined;

  const allowed = new Set(
    claim.allowedVerbs.map((v) => v.trim().toLowerCase()),
  );
  if (allowed.has(attempt.verb)) return undefined;

  const targetRepo = attempt.repo ?? claim.repo;
  if (!sameRepo(targetRepo, claim.repo)) return undefined;

  const target = attempt.issueNumber === undefined
    ? targetRepo
    : `${targetRepo}#${attempt.issueNumber}`;
  const isClaim = attempt.issueNumber === claim.issueNumber;
  return {
    allowed: false,
    marker: "ISSUE_LIFECYCLE_REFUSED",
    reason: `Refused 'gh ${info.verb}' on ${target} from the agent ` +
      `subprocess — issue lifecycle changes (` +
      `${ISSUE_LIFECYCLE_VERBS.join(", ")}) on ${claim.repo} are the ` +
      `worker's or a human's decision, not the implementing agent's` +
      (isClaim ? ` (this run's claimed issue)` : "") +
      `. Post your findings as a comment instead: a run that is blocked on ` +
      `another issue should say so in a section beginning "## Blocked:" and ` +
      `name the dependency as "Depends on owner/repo#N", and the worker ` +
      `defers the issue rather than closing it.`,
  };
}

/**
 * Refuse a PR-lifecycle decision in the claimed repo (Issue #1462).
 *
 * The sibling of {@link refuseClaimedIssueLifecycle}, and the same principle:
 * the agent decides what the *code* should be, not that the pull request
 * carrying it is merged, closed, reopened, marked ready or approved. Those are
 * the worker's calls, and the worker makes them through `direct_merge.ts` —
 * inside its own Deno process, which never traverses this guard — where CI
 * freshness and the default-branch human-approval gate are applied. A
 * prompt-injected agent running `gh pr merge` skips all of it.
 *
 * Scoped exactly as the issue-lifecycle refusal is, and for the same reasons:
 * a command naming a *different* repo is left to the write-repo allowlist,
 * which refuses it already, and a command naming no repo is `gh`'s cwd form,
 * which during a coding run is the claimed repo — so it is treated as naming
 * the claim, the fail-closed direction.
 *
 * `ClaimedIssue.allowedVerbs` is deliberately NOT consulted. It is an
 * *issue*-verb allowance — the shim spells it `--allow-issue-verb`, and it
 * defaults to `edit` so the `needs-human` escalation keeps working. Reading it
 * here would mean a future route that permitted `close` on its planning issue
 * silently permitted `gh pr close` too. No route grants a PR verb, so there is
 * nothing to read.
 */
function refuseClaimedPrLifecycle(
  args: readonly string[],
  info: MutationInfo,
  ctx: GhGuardContext,
): GhGuardDecision | undefined {
  const claim = ctx.claimedIssue;
  if (!claim) return undefined;

  const attempt = classifyPrLifecycle(args, info);
  if (!attempt) return undefined;

  const targetRepo = attempt.repo ?? claim.repo;
  if (!sameRepo(targetRepo, claim.repo)) return undefined;

  const target = attempt.prNumber === undefined
    ? targetRepo
    : `${targetRepo}#${attempt.prNumber}`;
  return {
    allowed: false,
    marker: "PR_LIFECYCLE_REFUSED",
    reason: `Refused 'gh ${info.verb}' on ${target} from the agent ` +
      `subprocess — pull request lifecycle decisions (` +
      `${PR_LIFECYCLE_VERBS.join(", ")}) on ${claim.repo} are the worker's ` +
      `or a human's, not the implementing agent's. The worker merges through ` +
      `its own path, which re-checks CI status, branch freshness and the ` +
      `default-branch approval gate; a merge issued here has none of them. ` +
      `'gh pr create', 'gh pr view', 'gh pr list', 'gh pr comment' and ` +
      `'gh pr edit' (other than ` +
      `--base) are unaffected. If the ` +
      `PR should not land, say so in a comment rather than closing it.`,
  };
}

/**
 * Decide whether one agent `gh` invocation may proceed.
 *
 * @param args - Arguments about to be passed to the `gh` binary.
 * @param ctx - The run's write-repo allowlist state.
 * @returns The verdict; `allowed: false` carries a marker and a reason.
 */
export function evaluateGhCommand(
  rawArgs: readonly string[],
  ctx: GhGuardContext,
): GhGuardDecision {
  // Issue #3568: every check below reads one canonical spelling of the
  // command — a `gh api` call with its flags after the root, an explicit
  // method and its endpoint as GitHub routes it — so a rule written against
  // one spelling holds for every spelling gh and GitHub treat the same.
  const args = canonicaliseGhArgs(rawArgs);
  const info = classifyGhMutation(args);

  if (info) {
    // Every forbidden label is checked, not just the first: a command adding
    // `needs-human,failed` must still be refused for `failed` even though the
    // escalation label beside it is permitted (Issue #1422).
    const forbidden = extractLabelValues(args)
      .filter((l) => FORBIDDEN_LABELS.has(normaliseLabelName(l)))
      .find((l) => !isPermittedEscalation(l, args, info, ctx));
    if (forbidden !== undefined) {
      return {
        allowed: false,
        marker: "WORKER_LABEL_REFUSED",
        reason: `label=${forbidden} verb=${info.verb} ` +
          `caller=agent-subprocess reason=reserved_workflow_label`,
      };
    }

    // Issue #2518: the same denylist on the label DEFINITION path — the
    // `gh label` positional and the `gh api …/labels` REST spelling of it.
    // `isPermittedEscalation` deliberately does not apply: applying
    // `needs-human` to the run's own issue is the sanctioned ask for a human,
    // but deleting or renaming the label itself withdraws that route from
    // every later run.
    const defined = [
      ...labelDefinitionNames(args),
      ...apiLabelDefinitionNames(args, info),
    ].find((l) => FORBIDDEN_LABELS.has(normaliseLabelName(l)));
    if (defined !== undefined) {
      return {
        allowed: false,
        marker: "WORKER_LABEL_REFUSED",
        reason: `label=${defined} verb=${info.verb} ` +
          `caller=agent-subprocess reason=reserved_workflow_label_definition`,
      };
    }

    const lifecycleRefusal = refuseClaimedIssueLifecycle(args, info, ctx);
    if (lifecycleRefusal) return lifecycleRefusal;

    // Issue #1462: the same reasoning one step further along the workflow.
    // `classifyIssueLifecycle` returns `undefined` for a PR operation by
    // design, so `gh pr merge` on the claimed repo reached the write-repo
    // allowlist — which allows it, the claimed repo being on the allowlist by
    // construction — and merged the agent's own PR with none of the checks
    // `direct_merge.ts` applies.
    const prRefusal = refuseClaimedPrLifecycle(args, info, ctx);
    if (prRefusal) return prRefusal;

    // Issue #3433: retargeting a PR is the worker's call. Moving a
    // milestone-fix or milestone child PR to the default branch bypasses the
    // milestone's final review. Pure guard, so it cannot read the PR's
    // head/base: every base change from the agent is refused.
    if (classifyPrBaseChange(args, ctx.readBodyFile)) {
      return {
        allowed: false,
        marker: "PR_BASE_CHANGE_REFUSED",
        reason: `Refused 'gh ${info.verb}' from the agent subprocess — ` +
          `changing a pull request's base branch is the worker's call: ` +
          `moving a milestone-fix or milestone child PR to the default ` +
          `branch bypasses the milestone's final review (Issue #3433). ` +
          `'gh pr edit' for the title, body or labels is unaffected; a ` +
          `GraphQL request that may carry an 'updatePullRequest' mutation, or ` +
          `whose document cannot be read, is refused whole, since the ` +
          `mutation can carry the base. If a ` +
          `PR's base looks wrong, say so in a comment.`,
      };
    }

    // Issue #11/#90/#91: a REST mutation whose body is supplied by `--input`
    // (or an `@file`-sourced query) is argv-invisible, so `extractLabelValues`
    // above saw nothing to reject — a prompt-injected agent could hide a
    // reserved label in the file. #90 failed closed on every such body; #91
    // restores the legitimate case: when the argv names a *readable file* and
    // a reader is supplied, read it and scan for reserved labels. Only a body
    // that is successfully parsed and fully understood is allowed through;
    // stdin (`--input -`), a `@file` field value, an unreadable path, invalid
    // JSON, or an unrecognised shape all carry no readable `bodyFilePath` (or
    // fail the scan) and stay refused. This sits WITH the reserved-label
    // check, before the `ctx.active` early return, so the backstop is as
    // unconditional as the denylist it guards. TOCTOU: the agent could rewrite
    // the file between this read and `gh`'s — not closable from a PATH shim,
    // and no worse than #90; the argv-visible path has no such window.
    if (info.unreadableBody) {
      if (info.bodyFilePath !== undefined && ctx.readBodyFile) {
        let text: string;
        try {
          text = ctx.readBodyFile(info.bodyFilePath);
        } catch {
          return unreadableBodyRefusal(info.verb);
        }
        const scan = scanBodyForForbiddenLabel(text);
        if (scan.kind === "forbidden") {
          return {
            allowed: false,
            marker: "WORKER_LABEL_REFUSED",
            reason: `label=${scan.label} verb=${info.verb} ` +
              `caller=agent-subprocess ` +
              `reason=reserved_workflow_label_in_input_body`,
          };
        }
        if (scan.kind === "unreadable") return unreadableBodyRefusal(info.verb);
        // scan.kind === "clean": the body carries no reserved label — fall
        // through to the write-repo allowlist checks below, which still apply.
      } else {
        return unreadableBodyRefusal(info.verb);
      }
    }
  }

  // Issue #187: a command that rewrites the local `gh` installation —
  // credentials, config, aliases, extensions — changes nothing on GitHub, so
  // `classifyGhMutation` reports no repo write and it reached here as a
  // "read" (or, since Issue #1396, as a `non-repo` extension mutation the
  // write-repo allowlist has nothing to compare).
  // It is not one: the wrapper pins `GH_CONFIG_DIR` to the worker's own
  // persistent identity directory (or, on a claimed-issue GitHub App run, to
  // the agent's own per-run directory), so a credential written there
  // re-points every later `gh` call from that directory, the worker's
  // included on runs that pin its own. Refused unconditionally,
  // like the unknown-root check below — credentials are provisioned once by
  // `setup.sh` and consumed read-only, so no run has a legitimate use for one.
  // Ahead of that check so the more specific refusal wins when both apply.
  const localState = classifyGhLocalStateChange(args);
  if (localState) {
    return {
      allowed: false,
      marker: "GH_LOCAL_STATE_REFUSED",
      reason: `Refused 'gh ${localState.root} ${localState.verb}' from the ` +
        `agent subprocess — it rewrites ${localState.target} of this run's ` +
        `gh installation, which every later gh call from the pinned ` +
        `GH_CONFIG_DIR then uses (the worker's included, where that is its own ` +
        `directory). Credentials are provisioned non-interactively by setup.sh ` +
        `and consumed read-only; the read verbs ('gh auth status', ` +
        `'gh config get', 'gh extension list') are unaffected.`,
    };
  }

  // Issue #1371: the guard classifies argv, so everything above holds only
  // while the guarded channel is the agent's only route to GitHub. `gh auth
  // token` and `gh auth status --show-token` print the run's credential, which
  // is the one value that makes every later call unguarded — the guard was
  // handing out its own bypass on request. They change nothing, on GitHub or
  // locally, so neither the mutation classifier nor the local-state check saw
  // them. Refused unconditionally: nothing in a run needs to *see* the token
  // to use it, and plain `gh auth status` stays allowed for the health checks.
  const disclosure = classifyGhCredentialDisclosure(args);
  if (disclosure) {
    return {
      allowed: false,
      marker: "GH_CREDENTIAL_DISCLOSURE_REFUSED",
      reason: `Refused 'gh ${disclosure.root} ${disclosure.verb}' from the ` +
        `agent subprocess — it prints ${disclosure.disclosed} in plaintext, ` +
        `and a credential the agent holds directly is one this guard can no ` +
        `longer mediate. gh authenticates itself (from the run's token, or ` +
        `else the pinned GH_CONFIG_DIR), so no run needs to read the ` +
        `token; plain 'gh auth status' is unaffected.`,
    };
  }

  // Issue #3866: a root the real binary does not implement is expanded from
  // the `gh` config aliases (or an extension) before it runs, so the write it
  // performs appears nowhere in this argv. Fail closed — including when the
  // allowlist is inert, because the reserved-label check above is unconditional
  // and an alias hides its labels just as effectively as its repo.
  const root = ghRootCommand(args);
  if (root !== undefined && !GH_KNOWN_ROOT_COMMANDS.has(root)) {
    return {
      allowed: false,
      marker: "GH_UNKNOWN_COMMAND",
      reason: `Refused 'gh ${root}' from the agent subprocess — not a known ` +
        `gh command, so it is an alias or an extension whose real command ` +
        `this guard cannot see. Run the underlying gh command directly.`,
    };
  }

  // Reads change nothing on GitHub and are never the exfiltration sink — the
  // worker's own chokepoint takes the same view.
  if (!info) return { allowed: true };

  if (!ctx.active) return { allowed: true };

  // Issue #3703: fail closed on an undeterminable target — a GraphQL
  // mutation, a `gh gist create`, an endpoint that names no repo. Mirrors
  // `enforceGhWriteAllowlist`.
  if (info.scope === "unknown") {
    return {
      allowed: false,
      marker: "WRITE_TARGET_UNDETERMINABLE",
      reason: `Refused ${info.verb} from the agent subprocess — target repo ` +
        `not derivable${info.target ? ` (${info.target})` : ""}, ` +
        `failing closed`,
    };
  }

  if (!info.repo) return { allowed: true };

  const allowed = new Set(
    ctx.allowedRepos.map((r) => r.trim().toLowerCase()).filter((r) =>
      r.length > 0
    ),
  );
  if (allowed.has(info.repo.trim().toLowerCase())) return { allowed: true };

  return {
    allowed: false,
    marker: "WRITE_REPO_BLOCKED",
    reason: `Refused ${info.verb} to ${info.repo} from the agent subprocess ` +
      `— not on run allowlist [${[...allowed].sort().join(", ")}]`,
  };
}
