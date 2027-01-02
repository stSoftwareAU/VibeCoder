/**
 * Mixed-verification classification and intake (Issues #5971, #6334).
 *
 * Issue #5971 classifies each acceptance criterion as executable work or
 * post-release evidence. Issue #6334 settles what becomes of the evidence: an
 * observation that needs a live account, broker, device, client or production
 * read is recorded as **unknown**, never as accepted. It keeps no coding issue
 * open, adds no hold, files no issue and asks nobody for anything. Everything
 * else is owed and is routed as before. Every doubt fails to owed.
 *
 * At intake a mixed issue is admitted unchanged. A pure-evidence issue that
 * carries `Requires deployment of #N` holds no code change and is closed; one
 * without that line which sits in a milestone is removed from it, so the
 * milestone can complete. One that open issues wait on is deferred a week at a
 * time instead of closed, and this intake re-checks it by itself.
 *
 * A criterion phrased as a precondition (`before activating`, `until the owner
 * approves`, `unless`) or as an enablement gate (`stays disabled`), or naming
 * approval, sign-off, enabling, activating or live trading, is a gate and is
 * never classified as evidence. Nor is one asking for a deliverable, and a body
 * that states repository work outside its criteria is not pure evidence.
 *
 * Every function here is pure except {@link runMixedVerificationIntake}, which
 * takes its effects as injected dependencies.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import { extractAcceptanceCriteria } from "./acceptance_criteria_gate.ts";
import { neutraliseCommentDelimiters } from "./agent_marker_neutralisation.ts";
import { subjectOf } from "./closure_criterion_match.ts";
import {
  BLOCKED_PREFIX_RE,
  EXTERNAL_PREFIX_RE,
  fieldValue,
} from "./closure_entry_grammar.ts";
import { isRequiredCheckName } from "./worker_record_block.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import { redactSecrets } from "./secret_redaction.ts";

/** How a single acceptance criterion is classified at intake. */
export type CriterionClass = "executable" | "post_release_evidence";

// A verification term. Literal alternation with one bounded `\b` on each end;
// no nested or overlapping quantifiers, so the pattern is ReDoS safe.
const VERIFICATION_TERM_RE =
  /\b(?:verif(?:y|ies|ied|ication)|confirm(?:s|ed)?|observ(?:e|es|ed|ation)|validat(?:e|es|ed|ion)|evidence|prove(?:s|n)?|sign-off|sign[ \t]+off|signoff|log[ \t]+in|login)\b/i;

// A post-release or real-world context. Each separator is a single bounded
// `[ \t]+` run, so no two quantifiers can overlap. The optional word after
// real/actual is a single `\w+` run followed by one `[ \t]+` run; the two are
// disjoint (a word character is never a space or tab), so it is ReDoS safe.
const POST_RELEASE_CONTEXT_RE = new RegExp(
  [
    String
      .raw`\bafter[ \t]+(?:the[ \t]+)?(?:deploy|deployment|deployed|release|merge)\b`,
    String.raw`\bpost(?:-|[ \t]+)(?:release|deploy|deployment)\b`,
    String.raw`\bonce[ \t]+(?:deployed|released|live)\b`,
    String.raw`\bin[ \t]+production\b`,
    String.raw`\bproduction[ \t]+(?:read|data|deployment|environment)\b`,
    String.raw`\blive[ \t]+(?:account|environment|client|system)\b`,
    String
      .raw`\b(?:real|actual)[ \t]+(?:\w+[ \t]+)?(?:account|client|user|broker|brokerage|device|login)\b`,
    String.raw`\b(?:is|are|was|were|been|gets?)[ \t]+deployed\b`,
    String.raw`\b(?:owner|operator)[ \t]+(?:verif|confirm|observ|check)\w*`,
  ].join("|"),
  "i",
);

// A precondition or enablement gate. A criterion that gates a later step
// (`before activating`, `prior to switching on`, `until the owner approves`,
// `unless`) is owed before that step, so it stays in the code issue whatever
// it verifies (PR #5974 review). Literal alternations with one bounded
// `[ \t]+` run each, so the pattern is ReDoS safe.
const ACTIVATION_GATE_RE =
  /\b(?:before|prior[ \t]+to|until|unless|pre-?conditions?|enablement)\b|\bstays?[ \t]+disabled\b|\bdisabled[ \t]+by[ \t]+default\b/i;

// The space before a verb's particle, with up to six words of object between
// them ("turn the order route on"). A word may not end in clause punctuation,
// so the particle is never taken from a later clause. Each word is at most 40
// characters and ends at a space or tab, so the fragment is ReDoS safe.
const BEFORE_PARTICLE = String
  .raw`[ \t]+(?:\S{0,39}[^\s.,;:!?][ \t]+){0,6}`;

// A consequential approval or activation gate, whatever its wording (PR #5974
// review, second finding). "Live trading requires owner sign-off on the real
// broker account" gates an activation without saying before/until/unless, so
// the classifier fails closed: a criterion naming approval, authorisation,
// sign-off, enabling, activating, switching or turning on, going live (go-live
// included) or live order flow is a gate and stays in the code issue. The verb
// may be split from its "on" or "off". Each alternative has at most one bounded
// gap, so the pattern is ReDoS safe.
const CONSEQUENTIAL_GATE_RE = new RegExp(
  [
    String.raw`\b(?:approv(?:al|e|es|ed|ing)`,
    String.raw`authori[sz](?:ation|e|es|ed|ing)`,
    String.raw`sign-?off`,
    String.raw`sign(?:s|ed|ing)?(?:-|${BEFORE_PARTICLE})off`,
    String.raw`enabl(?:e|es|ed|ing|ement)`,
    String.raw`activat(?:e|es|ed|ing|ion)`,
    String.raw`(?:switch(?:es|ed|ing)?|turn(?:s|ed|ing)?)${BEFORE_PARTICLE}on`,
    String.raw`go(?:es|ing)?(?:-|[ \t]+)live`,
    String.raw`live[ \t]+(?:trading|orders)`,
    String.raw`order[ \t]+submission)\b`,
  ].join("|"),
  "i",
);

// Automated or hermetic checks. These run in CI and stay executable.
const AUTOMATED_CHECK_RE =
  /\b(?:automated[ \t]+tests?|unit[ \t]+tests?|regression[ \t]+tests?|hermetic|fixtures?|synthetic|in[ \t]+ci)\b/i;

// A version-controlled deliverable: the text opens with a build verb, or names
// a diagnostic, a collector, evidence collection (or data collection) or
// anything automated. Other artefact nouns
// (dashboard, command, script) also name things an owner merely reads, so the
// build verbs alone cover them. The opening emphasis run, the optional
// article and the verb are disjoint, and each separator is one `[ \t]+` run,
// so the pattern is linear and ReDoS safe.
const BUILD_DELIVERABLE_RE =
  /^[`*_]*(?:(?:the[ \t]+worker|a|the)[ \t]+)?(?:add|build|create|implement|write|provide|extend|update|automate|document)s?\b|\b(?:diagnostics?|collectors?|automated|(?:evidence|data)[- ]collection)\b/i;

// An artefact that itself does the verifying ("a script verifies ...") is a
// deliverable. Each separator is one `[ \t]+` run between literal words, so the
// pattern is ReDoS safe.
const ARTEFACT_ACTS_RE =
  /\b(?:script|command|tool|job|workflow|probe|checker|endpoint|pipeline|monitor)s?[ \t]+(?:(?:that|which|to)[ \t]+)?(?:verif(?:y|ies)|confirms?|validates?|checks?|observes?|records?|proves?|reads?|collects?|reports?)\b/i;

/** Whether text asks for a version-controlled deliverable. */
function asksForDeliverable(text: string): boolean {
  return BUILD_DELIVERABLE_RE.test(text) || ARTEFACT_ACTS_RE.test(text);
}

/**
 * Classify one acceptance criterion.
 *
 * A criterion is post-release evidence only when it names a verification term
 * AND a post-release or real-world context, AND it is neither a precondition
 * or activation gate (worded before/until/unless, or naming approval,
 * authorisation, sign-off, enabling, activating or live trading at all) nor an
 * automated check, nor a request for a version-controlled deliverable (it opens
 * with a build verb, names a diagnostic, collector, evidence collection, data
 * collection or anything automated, or names a script, job, probe or the like
 * that does the verifying), even one that names a live context.
 * Everything else stays executable, so the rule fails towards
 * keeping work in the code issue.
 *
 * @param text - One checkbox-stripped criterion, as `extractAcceptanceCriteria` returns it.
 */
export function classifyCriterion(text: string): CriterionClass {
  const evidence = VERIFICATION_TERM_RE.test(text) &&
    POST_RELEASE_CONTEXT_RE.test(text) &&
    !ACTIVATION_GATE_RE.test(text) &&
    !CONSEQUENTIAL_GATE_RE.test(text) &&
    !AUTOMATED_CHECK_RE.test(text) &&
    !asksForDeliverable(text);
  return evidence ? "post_release_evidence" : "executable";
}

/** The acceptance criteria of an issue body, split by classification. */
export interface MixedVerificationAssessment {
  /** True when the body carries both executable and post-release evidence criteria. */
  mixed: boolean;
  /** Criteria the code issue keeps, in body order. */
  executable: string[];
  /** Criteria that verify the deployed code, in body order. */
  evidence: string[];
}

/**
 * Assess an issue body's acceptance criteria for mixed verification.
 *
 * Reads the criteria with the existing `extractAcceptanceCriteria`. No criteria
 * list means nothing to split, so the body is not mixed.
 *
 * @param issueBody - The raw issue body.
 */
export function assessMixedVerification(
  issueBody: string,
): MixedVerificationAssessment {
  const executable: string[] = [];
  const evidence: string[] = [];
  for (const criterion of extractAcceptanceCriteria(issueBody)) {
    if (classifyCriterion(criterion) === "executable") {
      executable.push(criterion);
    } else {
      evidence.push(criterion);
    }
  }
  return {
    mixed: executable.length > 0 && evidence.length > 0,
    executable,
    evidence,
  };
}

// A body line that states repository work: a heading naming it, or a line that
// opens with a change verb after its list marker, checkbox and emphasis. Both
// are tested one line at a time; adjacent quantifiers match disjoint text apart
// from one optional marker, so they are ReDoS safe.
const HEADING_LINE_RE = /^[ \t]{0,3}#{1,6}[ \t]/;
const WORK_HEADING_RE =
  /\b(?:deliverables?|implementation|proposed[ \t]+(?:change|fix|solution)s?|tasks?|work[ \t]+items?)\b/i;
const WORK_LINE_RE =
  /^(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(?:\[[ xX]\][ \t]*)?[*_`]*(?:add|build|create|implement|write|provide|extend|update|automate|document|fix|remove|change|replace|refactor|wire|make|ensure|rename|migrate|move|allow|support|stop|prevent|introduce|rework|correct|handle|return|show|expose|use|switch|set|drop|delete|convert|improve|adjust|restore|repair|resolve|publish|configure|enable|disable)\b/i;

/** Whether any line states repository work. Fenced or quoted text counts. */
function statesRepositoryWork(issueBody: string): boolean {
  return issueBody.split("\n").some((line) =>
    HEADING_LINE_RE.test(line)
      ? WORK_HEADING_RE.test(line)
      : WORK_LINE_RE.test(line.trimStart())
  );
}

/**
 * Whether every acceptance criterion of a body verifies deployed code: at least
 * one post-release evidence criterion and no executable one (Issue #5971), and
 * no line of the body states repository work (Issue #6334).
 *
 * @param issueBody - The raw issue body.
 */
export function isPureEvidence(issueBody: string): boolean {
  const { evidence, executable } = assessMixedVerification(issueBody);
  return evidence.length > 0 && executable.length === 0 &&
    !statesRepositoryWork(issueBody);
}

/*
 * The patterns below read agent-written text. They run over whitespace-collapsed
 * text, every separator is a literal, and every open run is bounded, so each is
 * ReDoS safe.
 */

// A subject that opens with an operation somebody has to carry out.
const OPENS_WITH_OPERATION_RE =
  /^[`*_]*(?:(?:an|the) )?(?:(?:operator|owner|maintainer|person) )?(?:must )?(?:manually )?(?:deploys?|runs?|installs?|provisions?|rotates?|configures?|migrates?|grants?|apply|applies|decides?|chooses?|purchases?)\b/i;

// A reason that names repository work still to be done.
const UNFINISHED_WORK_RE =
  /\bnot (?:yet )?(?:been )?(?:implemented|written|wired|built|added|coded|tested|covered|fixed|done|started|finished)\b|\bno (?:(?:automated|unit|regression|integration) )?(?:tests?|coverage|code|implementation|handler)\b|\b(?:todo|unimplemented|untested|fails?|failed|failing|defect|bug|broken|still to|remains to|follow[- ]?up)\b|\bneeds? (?:code|implementation|tests?)\b/i;

// "needs a ..." names owed work in the plain form only: in an explicit unknown
// it usually names what the reading needs, such as a live account.
const NEEDS_ARTICLE_RE = /\bneeds? (?:a|an)\b/i;

// A reason that still owes an operation somebody must carry out.
const OWED_OPERATION_RE = new RegExp(
  [
    String
      .raw`\b(?:must|should|has to|have to|needs to|need to|still to|yet to) (?:be )?(?:manually )?(?:run|deploy(?:ed)?|install(?:ed)?|provision(?:ed)?|rotated?|configured?|migrated?|grant(?:ed)?|apply|applied|decided?|choose|chosen|purchased?|releas(?:e|ed|ing)|publish(?:ed|ing)?|ship(?:ped|ping)?|enabl(?:e|ed|ing)|roll(?:ed|ing)?(?:-|${BEFORE_PARTICLE})out)\b`,
    String
      .raw`\b(?:awaiting|waiting for|waiting on|pending)\b[^.;\n]{0,60}?\b(?:deploy(?:ment)?|migration|installation|provisioning|rotation|configuration|grant|decision|purchase)\b`,
  ].join("|"),
  "i",
);

// A role somebody fills, the words that may sit between it and its verb, and
// the observing words, which change nothing. Each alternative is a literal and
// the gap is bounded, so patterns built from them are ReDoS safe.
const ROLE = String
  .raw`\b(?:operator|owner|maintainer|administrator|person|somebody|someone)s?\b`;
const BEFORE_VERB = String
  .raw`(?: (?:must|should|shall|will|can|may|might|would|could|has|have|had|is|are|needs?|to|not|yet|still|also|only|manually)){0,6}`;
const OBSERVING = String
  .raw`(?:reads?|reading|checks?|checked|checking|confirm(?:s|ed|ing|ation)?|observ(?:e|es|ed|ing|ations?)|verif(?:y|ies|ied|ying|ication)|views?|viewed|viewing|records?|recorded|recording|compar(?:e|es|ed|ing)|reports?|reported|reporting)\b`;

// A step of a named role: whatever follows the role is owed unless it is an
// observing word, so no list of step verbs is needed.
const ROLE_STEP_RE = new RegExp(
  String.raw`${ROLE}(?!(?:['’]s)?${BEFORE_VERB} ${OBSERVING})`,
  "i",
);

// A role's observation with a further step joined to it. The gap is bounded.
const ROLE_THEN_STEP_RE = new RegExp(
  String.raw`${ROLE}[^.;]{0,200}?\b(?:and|then)\b`,
  "i",
);

// A passive step with nobody named ("must be armed").
const PASSIVE_STEP_RE = new RegExp(
  String
    .raw`\b(?:must|should|has to|have to|needs to|need to|still to|yet to) be (?!(?:manually )?(?:seen\b|${OBSERVING}))`,
  "i",
);

// An action that is itself an observation opens with one. The opening emphasis
// run and each optional group are disjoint, so the pattern is ReDoS safe.
const OPENS_WITH_OBSERVATION_RE = new RegExp(
  String
    .raw`^[\x60*_]*(?:post[- ](?:release|deploy|deployment) )?(?:(?:an|the) )?(?:${ROLE}${BEFORE_VERB} )?${OBSERVING}`,
  "i",
);

// Something said to be switched off: an activation gate. Every separator is a
// literal space and each optional word is fixed, so it is ReDoS safe.
const SWITCHED_OFF_RE =
  /\b(?:is|are|was|were|still|currently|remains?|stays?|left|kept) (?:still |currently )?(?:switched |turned )?(?:off|disabled|inactive)\b|\bnot (?:yet )?(?:switched|turned) on\b/i;

// An `external:` action that opens with a release step. A bare `release` is not
// an operation word anywhere else: "post-release observation" stays unknown.
// The pattern is anchored, with one bounded gap, so it is ReDoS safe.
const OPENS_WITH_RELEASE_STEP_RE = new RegExp(
  String
    .raw`^[\x60*_]*(?:releas(?:e|ing)|publish(?:ing)?|ship(?:ping)?|roll(?:ing)?(?:-|${BEFORE_PARTICLE})out)\b`,
  "i",
);

// A reason that names a manual deploy, in either word order.
const MANUAL_DEPLOY_RE =
  /\bmanual(?:ly)?\b[^.;\n]{0,160}?\bdeploy|\bdeploy(?:ed|ment)?\b[^.;\n]{0,160}?\bmanually\b/i;

// A reason that asks for an operation, decision or credential. A verb after
// this/the/that/implementing is a noun ("the implementing run").
const OPERATION_RE = new RegExp(
  [
    String
      .raw`\b(?<!\b(?:this|the|that|implementing) )(?:runs?|deploys?|installs?|provisions?|rotates?|configures?|migrates?|grants?|apply|applies|decides?|chooses?|purchases?)\b`,
    String.raw`\b(?:credentials?|secrets?|decisions?|choices?)\b`,
    MANUAL_DEPLOY_RE.source,
  ].join("|"),
  "i",
);

// The explicit `external: unknown — ...` form, read after the prefix is gone.
const EXPLICIT_UNKNOWN_RE = /^[`*_]*unknown\b[`*_]* ?(?:[—–:-]|$)/i;

// A system outside the repository, beside POST_RELEASE_CONTEXT_RE.
const EXTERNAL_SYSTEM_RE =
  /\b(?:authenticated|broker|brokerage|existing[ -]order|existing broker order|physical device)\b/i;

// The observation is unavailable, or what exists cannot prove it.
const UNAVAILABLE_RE =
  /\bno\b[^.;\n]{0,160}?\b(?:observations?|read[ -]?backs?|readings|evidence|orders?) (?:is|are|was|were) (?:yet )?(?:available|observed|obtained|recorded|captured|collected|possible)\b|\b(?:has|have|was|were) not (?:yet )?(?:been )?(?:observed|read[ -]back)\b|\b(?:(?:do|does|did|can) not|cannot) (?:prove\b|establish\b[^.;\n]{0,60}?\b(?:enforcement|eligibility|persistence|acceptance|behaviour)\b)|\b(?:is|are|was|were) unavailable\b|\bnot available\b/i;

// Unverified counts as unavailable only for an evidence-classed subject: for
// any other it may be doable work.
const UNVERIFIED_RE =
  /\b(?:has|have|was|were) not (?:yet )?(?:been )?(?:confirmed|verified)\b/i;

// What the repository's own tests or code do not do is owed work. The gap is
// bounded, so the pattern is ReDoS safe.
const REPOSITORY_SHORTFALL_RE =
  /\b(?:tests?|suites?|coverage|stubs?|mocks?|fakes?|fixtures?|adapters?|handlers?|code|implementation|modules?|components?|paths?|logic|flows?|branch(?:es)?|functions?)\b[^.;\n]{0,80}?\b(?:(?:do|does|did|can|could|has|have|was|were|is|are) not|cannot)\b/i;

/** The longest text quoted from one entry in the unknown-results section. */
const UNKNOWN_ENTRY_MAX_CHARS = 300;

/** Text with every whitespace run collapsed to one space. */
function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Whether a phrase names a gate that an observation must never stand in for. */
function namesGate(text: string): boolean {
  return ACTIVATION_GATE_RE.test(text) || CONSEQUENTIAL_GATE_RE.test(text);
}

/**
 * Whether a reason states a step somebody still has to take: anything a named
 * role does beyond observing, or a passive "must be" that is not an observation.
 */
function statesOwedStep(detail: string): boolean {
  return ROLE_STEP_RE.test(detail) || ROLE_THEN_STEP_RE.test(detail) ||
    PASSIVE_STEP_RE.test(detail) || OWED_OPERATION_RE.test(detail);
}

/**
 * Whether one unmet closure entry only records an observation nobody here can
 * make (Issue #6334). The `evidence:` field never influences the answer.
 *
 * A subject that asks for a version-controlled deliverable (evidence collection
 * included) is owed whatever its reason says, the explicit form included. So is
 * an entry waiting on a required check ({@link requiredCheckWait}), or saying
 * repository administration is unavailable or required: that is a refused
 * write, not an observation. So is one whose subject or reason says something
 * is switched off, disabled, inactive or not yet switched on: that is an
 * activation gate.
 *
 * A stated step is owed in either form ({@link statesOwedStep}). A reason that
 * names an operator, owner, maintainer, administrator or person owes a step
 * unless what that role does only observes (reading, checking, confirming,
 * observing, verifying, viewing, recording, comparing or reporting) and no
 * further step is joined to it. The verb of the step does not matter. "Not
 * deployed yet" with nobody named is the normal post-release wait.
 *
 * An `external:` action that opens with releasing, publishing, shipping or
 * rolling out is owed.
 *
 * The explicit `external: unknown` form is still owed when its reason names an
 * approval or activation gate, a manual deploy, or an operation that must still
 * be carried out. The precondition wording (before/until), `needs a` and the
 * other operation words are not applied to it, because
 * they are normal in the reason for an observation.
 *
 * Outside the explicit form a live context alone is never enough. For an
 * evidence-classed subject the reason must say the observation is unavailable or
 * unverified, or open with the observation itself with no further step joined to
 * it. Otherwise it must name a post-release context or an external system and
 * the unavailability, which "not verified" or "not confirmed" alone is not. A
 * reason saying what the repository's own tests or code do not do, or have not
 * had done to them, is owed.
 *
 * @param entry - One `partial` or `missing` closure entry.
 */
export function isUnknownEvidence(entry: string): boolean {
  const flat = flatten(entry);
  const reason = fieldValue(flat, "reason");
  if (reason === null || BLOCKED_PREFIX_RE.test(reason)) return false;
  const subject = subjectOf({
    status: "missing",
    hasEvidence: false,
    hasReason: true,
    text: flat,
  });
  // An entry that names no criterion cannot be judged, so it is owed.
  if (!/[\p{L}\p{N}]/u.test(subject)) return false;
  if (
    namesGate(subject) || AUTOMATED_CHECK_RE.test(subject) ||
    OPENS_WITH_OPERATION_RE.test(subject) ||
    asksForDeliverable(subject) || requiredCheckWait(entry) !== undefined
  ) {
    return false;
  }
  const detail = reason.replace(EXTERNAL_PREFIX_RE, "");
  if (ADMIN_UNAVAILABLE_RE.test(detail)) return false;
  if (UNFINISHED_WORK_RE.test(detail)) return false;
  if (SWITCHED_OFF_RE.test(subject) || SWITCHED_OFF_RE.test(detail)) {
    return false;
  }
  if (statesOwedStep(detail)) return false;
  if (detail !== reason && OPENS_WITH_RELEASE_STEP_RE.test(detail)) {
    return false;
  }
  if (detail !== reason && EXPLICIT_UNKNOWN_RE.test(detail)) {
    return !CONSEQUENTIAL_GATE_RE.test(detail) &&
      !MANUAL_DEPLOY_RE.test(detail);
  }
  if (
    NEEDS_ARTICLE_RE.test(detail) || namesGate(detail) ||
    OPERATION_RE.test(detail) || REPOSITORY_SHORTFALL_RE.test(detail)
  ) {
    return false;
  }
  if (classifyCriterion(subject) === "post_release_evidence") {
    return UNAVAILABLE_RE.test(detail) || UNVERIFIED_RE.test(detail) ||
      (OPENS_WITH_OBSERVATION_RE.test(detail) &&
        !/\b(?:and|then)\b/i.test(detail));
  }
  const context = POST_RELEASE_CONTEXT_RE.test(detail) ||
    EXTERNAL_SYSTEM_RE.test(detail);
  return context && UNAVAILABLE_RE.test(detail);
}

// `external: required check `NAME``, the explicit form (Issue #6334).
const EXPLICIT_CHECK_RE =
  /^[`*_]{0,8}external:[`*_]{0,8} {0,4}[`*_]{0,8}required check[*_]{0,8} {0,4}`([^`]{1,200})`/i;

// The entry names a prerequisite only an administrator configures.
const CHECK_SETTING_RE =
  /\b(?:required[- ](?:status[- ])?checks?|rulesets?|branch[- ]protection)\b/i;

// Repository administration is unavailable or required.
const ADMIN_UNAVAILABLE_RE = new RegExp(
  [
    String
      .raw`\badmin(?:istrator|istration|istrative)?(?: (?:access|rights?|permissions?))? (?:is |are |was |were )?(?:unavailable|not available|not granted|missing)\b`,
    String
      .raw`\b(?:repository|repo) admin(?:istrator|istration)?\b[^.;\n]{0,40}?\bmust\b`,
    String
      .raw`\brequires? (?:a )?(?:repository |repo )?admin(?:istrator|istration)?\b`,
  ].join("|"),
  "i",
);

// Administration is unavailable, or the configuration write was refused.
const ADMIN_REFUSED_RE = new RegExp(
  [
    ADMIN_UNAVAILABLE_RE.source,
    String
      .raw`\b(?:writes?|requests?|updates?|PUT|PATCH)\b[^.;\n]{0,80}?\b(?:(?:was|were|is|are) (?:both )?(?:refused|rejected|denied|forbidden)|returned (?:HTTP )?40[134]|failed (?:with )?\(?(?:HTTP )?40[34])\b`,
  ].join("|"),
  "i",
);

const ADMIN_REFUSED_ALL_RE = new RegExp(ADMIN_REFUSED_RE.source, "gi");

// The one refusal wording that holds an unfinished-work word.
const REFUSED_FAILURE_RE = /\bfailed (?:with )?\(?(?:HTTP )?40[34]\b/i;

/**
 * Whether a reason names unfinished work. A refused write's own "failed" does
 * not count; any other words inside the refusal match still do.
 */
function namesUnfinishedWork(reason: string): boolean {
  return UNFINISHED_WORK_RE.test(
    reason.replace(
      ADMIN_REFUSED_ALL_RE,
      (refusal) => refusal.replace(REFUSED_FAILURE_RE, " "),
    ),
  );
}

// The three wordings that name the check; each capture is bounded.
const CHECK_NAME_WORDINGS: readonly RegExp[] = [
  /`([^`]{1,100})` (?:must be|must become|becomes?) (?:a )?required\b/i,
  /\bomits? `([^`]{1,100})`/i,
  /\brequire[sd]? `([^`]{1,100})`/i,
];

// A reason that waits on the prerequisite another entry was refused.
const WAITS_ON_CHECK_RE =
  /\b(?:before|until|after|once|pending)\b[^.;\n]{0,60}?\b(?:required[- ](?:[A-Za-z0-9`_-]{1,40} ){0,3}checks?|rulesets?|branch[- ]protection)\b/i;

/** A criterion waiting on a required check, and its name when one is given. */
export interface RequiredCheckWait {
  check?: string;
}

/** An entry's subject and reason, and the reason alone; no `evidence:`. */
function subjectAndReason(
  entry: string,
): { text: string; reason: string } | undefined {
  const flat = flatten(entry);
  const value = fieldValue(flat, "reason");
  if (value === null || BLOCKED_PREFIX_RE.test(value)) return undefined;
  const reason = value.split(/\s(?:evidence|reviewer)\s*:/i)[0]!;
  const subject = subjectOf({
    status: "missing",
    hasEvidence: false,
    hasReason: true,
    text: flat,
  });
  return { text: `${subject} ${reason}`, reason };
}

/** The check name the text gives, when it gives a grammatical one. */
function namedCheck(text: string): RequiredCheckWait {
  for (const wording of CHECK_NAME_WORDINGS) {
    const name = wording.exec(text)?.[1];
    if (name !== undefined && isRequiredCheckName(name)) return { check: name };
  }
  return {};
}

/**
 * Whether one unmet entry waits on a required check only a repository
 * administrator can configure (Issue #6334): the explicit
 * ``external: required check `NAME` `` form, or a named check or ruleset beside
 * a refused or unavailable administration write.
 *
 * The explicit form with a name outside the grammar returns `undefined`, so
 * the entry is an ordinary `external:` step needing a manual release.
 *
 * @param entry - One `partial` or `missing` closure entry.
 */
export function requiredCheckWait(
  entry: string,
): RequiredCheckWait | undefined {
  const parts = subjectAndReason(entry);
  if (!parts) return undefined;
  const explicit = EXPLICIT_CHECK_RE.exec(parts.reason)?.[1];
  if (explicit !== undefined) {
    return isRequiredCheckName(explicit) ? { check: explicit } : undefined;
  }
  if (
    !CHECK_SETTING_RE.test(parts.text) ||
    !ADMIN_REFUSED_RE.test(parts.reason) ||
    namesUnfinishedWork(parts.reason.replace(EXTERNAL_PREFIX_RE, ""))
  ) {
    return undefined;
  }
  return namedCheck(parts.text);
}

/**
 * {@link requiredCheckWait} for a whole unmet set, order kept. When one entry
 * was refused the setting, a sibling saying it waits on that setting is waiting
 * too. An `external:` sibling or one owing an operation is not.
 *
 * @param entries - The unmet closure entries.
 */
export function requiredCheckWaits(
  entries: readonly string[],
): (RequiredCheckWait | undefined)[] {
  const direct = entries.map(requiredCheckWait);
  if (!direct.some((wait) => wait !== undefined)) return direct;
  return direct.map((wait, i) => {
    if (wait) return wait;
    const parts = subjectAndReason(entries[i]!);
    if (
      !parts || EXTERNAL_PREFIX_RE.test(parts.reason) ||
      !WAITS_ON_CHECK_RE.test(parts.reason) ||
      namesUnfinishedWork(parts.reason) ||
      OWED_OPERATION_RE.test(parts.reason) ||
      MANUAL_DEPLOY_RE.test(parts.reason)
    ) {
      return undefined;
    }
    return namedCheck(parts.text);
  });
}

/**
 * Split unmet closure entries into owed work and unknown results, order kept.
 *
 * @param entries - The `partial` and `missing` closure entries.
 */
export function partitionUnmetCriteria(
  entries: readonly string[],
): { owed: string[]; unknown: string[] } {
  const owed: string[] = [];
  const unknown: string[] = [];
  for (const entry of entries) {
    (isUnknownEvidence(entry) ? unknown : owed).push(entry);
  }
  return { owed, unknown };
}

/**
 * The section that records unknown results on a PR body or close comment.
 *
 * @param unknown - The entries {@link isUnknownEvidence} accepted.
 * @returns Markdown ending with a newline, or "" when there are none.
 */
export function buildUnknownEvidenceSection(
  unknown: readonly string[],
): string {
  if (unknown.length === 0) return "";
  const bullets = unknown.map((entry) => {
    const safe = neutraliseCommentDelimiters(redactSecrets(flatten(entry)));
    return `- ${safe.slice(0, UNKNOWN_ENTRY_MAX_CHARS)}`;
  });
  return [
    "## External results not verified",
    "",
    "These results can only be observed outside the repository. They are **unknown**, not accepted, and are not work left on the issue. Nobody is asked to supply them. The merge does not confirm them, and any approval, activation or manual-deploy gate that depends on them still applies.",
    "",
    ...bullets,
    "",
  ].join("\n");
}

/**
 * The comment that records why a pure-evidence issue left its milestone.
 *
 * @param milestone - The milestone the issue was removed from.
 * @param when - Where the removal happened, e.g. `at intake`.
 */
export function renderEvidenceDetachComment(
  milestone: string,
  when: string,
): string {
  return [
    `Removed from milestone '${milestone}' ${when} because every acceptance criterion verifies deployed code, and a milestone must not hold post-release verification that waits on its own rollup (Issue #5971).`,
    "",
    "- The issue body and criteria are unchanged.",
    "- The issue now runs outside the milestone, and the milestone can complete without it.",
  ].join("\n");
}

/**
 * The comment that closes a verification-only issue (Issue #6334).
 *
 * @param prerequisites - The issues its `Requires deployment of #N` lines name.
 */
export function renderVerificationOnlyCloseComment(
  prerequisites: readonly number[],
): string {
  const tracked = prerequisites.map((n) => `#${n}`).join(", ");
  return [
    `Closed because every acceptance criterion only observes delivered code. That code is tracked by ${tracked}, and this issue holds no repository change.`,
    "",
    "- The results remain unknown. This close does not accept them.",
    "- Nobody is asked to supply evidence.",
    "- A defect found later gets its own coding issue.",
  ].join("\n");
}

/** Marks the held comment, so the weekly re-check posts it only once. */
export const VERIFICATION_ONLY_HELD_MARKER =
  "<!-- vibe-verification-only-held -->";

/**
 * The comment that records why a verification-only issue stays open.
 *
 * @param dependants - The open issues that wait on it.
 */
export function renderDependantHoldComment(
  dependants: readonly string[],
): string {
  // The issue may be public: never name another repository in the comment.
  const waiting = [
    ...new Set(
      dependants.map((ref) =>
        ref.startsWith("#") ? ref : "an issue in another repository"
      ),
    ),
  ].join(", ");
  return [
    VERIFICATION_ONLY_HELD_MARKER,
    `This issue stays open because ${waiting} still waits on it.`,
    "",
    "- The result is unknown, and missing evidence does not open that gate.",
    "- Nobody is asked for evidence.",
    "- The worker checks again each week and closes this issue itself once no open issue under the same owner waits on it.",
  ].join("\n");
}

/** Injected effects for {@link runMixedVerificationIntake}. */
export interface MixedVerificationIntakeDeps {
  /** Close the issue as not planned with `comment`. */
  closeVerificationOnly(comment: string): Promise<void>;
  /** The open issues whose bodies declare a dependency on this one. */
  findOpenDependants(): Promise<string[]>;
  /** Defer the issue for its dependants instead of closing it, and say why. */
  holdForDependants(dependants: string[]): Promise<void>;
  /** Remove the issue from `milestone` and record why on the issue. */
  detachFromMilestone(milestone: string): Promise<void>;
}

/** The issue the intake runs on. */
export interface MixedVerificationIntakeInput {
  issueNumber: number;
  issueTitle: string;
  issueBody: string;
  /** The issue's milestone title; absent or empty means none. */
  milestone?: string;
}

/** What the intake did. `rejected` always carries the error text. */
export type MixedVerificationIntakeOutcome =
  | { kind: "admitted" }
  | { kind: "closed"; prerequisites: number[] }
  | { kind: "held"; dependants: string[] }
  | { kind: "detached"; milestone: string }
  | { kind: "rejected"; cause: string };

/**
 * Close or detach a pure-evidence issue, and admit everything else unchanged.
 * One that open issues still wait on is deferred rather than closed, and comes
 * back through here once the time passes. No issue is ever filed.
 *
 * @param input - The issue being admitted.
 * @param deps - The closing and milestone removal effects.
 */
export async function runMixedVerificationIntake(
  input: MixedVerificationIntakeInput,
  deps: MixedVerificationIntakeDeps,
): Promise<MixedVerificationIntakeOutcome> {
  try {
    if (!isPureEvidence(input.issueBody)) return { kind: "admitted" };
    const prerequisites = extractDeploymentPrerequisites(input.issueBody);
    if (prerequisites.length > 0) {
      // The dependency gate blocks only while this issue is open.
      const dependants = await deps.findOpenDependants();
      if (dependants.length > 0) {
        await deps.holdForDependants(dependants);
        return { kind: "held", dependants };
      }
      await deps.closeVerificationOnly(
        renderVerificationOnlyCloseComment(prerequisites),
      );
      return { kind: "closed", prerequisites };
    }
    if (input.milestone !== undefined && input.milestone !== "") {
      await deps.detachFromMilestone(input.milestone);
      return { kind: "detached", milestone: input.milestone };
    }
    return { kind: "admitted" };
  } catch (err) {
    return {
      kind: "rejected",
      cause: err instanceof Error ? err.message : String(err),
    };
  }
}
