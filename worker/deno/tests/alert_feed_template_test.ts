/**
 * Tests for the alert-feed idle-task template (Issue #3394, parent #3386 —
 * template #14).
 *
 * Coverage:
 *   - registration at module load; contract flags
 *   - title + body fingerprint dispatch signals; no raw placeholders
 *   - pure finding assembly from stubbed fetcher results (fingerprint,
 *     severity, title, feed-unavailable note, hard error)
 *   - runTask happy path: high/critical alerts present → one issue per alert
 *     filed with the `alert-feed` + `severity:*` labels
 *   - runTask edge case: zero alerts → "no findings", nothing filed
 *   - runTask dedup: an alert already in the known-open fingerprint list is
 *     skipped (no issue filed)
 *   - runTask fail-loud: a fetcher `error` result → ok:false (never throws)
 *   - feed-unavailable: a 403/404 feed is a non-fatal note, still ok:true
 *   - claim handler dispatches the wrapper to runTask
 *
 * Every test exercises the real functions against injected stubs — no network,
 * no filesystem, no Claude. Australian English throughout.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

import {
  ALERT_FEED_BODY_FINGERPRINT,
  ALERT_FEED_ISSUE_TITLE,
  ALERT_FEED_LABEL,
  alertFeedTemplate,
  buildCodeScanningFinding,
  buildDependabotFinding,
  collectAlertFindings,
  createAlertFeedTemplate,
  renderAlertFeedSummary,
  renderAlertFindingBody,
  splitLifecycleTrackedAlerts,
} from "../lib/idle_task_templates/alert_feed_template.ts";
import {
  type DependabotAlert,
  type DependabotAlertsResult,
  fetchDependabotAlerts,
} from "../lib/alert_feeds/dependabot_alerts.ts";
import type {
  CodeScanningAlert,
  CodeScanningAlertsResult,
} from "../lib/alert_feeds/code_scanning_alerts.ts";
import {
  alertFingerprintMarker,
  dependabotAlertFingerprint,
} from "../lib/alert_feeds/alert_fingerprint.ts";
import { getTemplate, listTemplates } from "../lib/idle_task_template.ts";
import {
  handleIdleTaskIssue,
  type HandleIdleTaskIssueDeps,
} from "../lib/idle_task_claim_handler.ts";
import { renderTrackingMarker } from "../lib/advisory_lifecycle.ts";
import type { Logger, Result } from "../types.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const STUB_PROMPT = [
  "# Alert Feed — New High/Critical Security Alerts (v1)",
  "",
  "Body describing the native alert feed.",
  "",
  "{{ATTRIBUTION_FOOTER}}",
].join("\n");

const okPrompt = (): Promise<Result<string>> =>
  Promise.resolve({ ok: true, value: STUB_PROMPT });

const okLabel = (): Promise<Result<void>> =>
  Promise.resolve({ ok: true, value: undefined });

/** Builds an alert; `advisoryIds` defaults to just the (overridden) GHSA id. */
function dependabotAlert(
  overrides: Partial<DependabotAlert> = {},
): DependabotAlert {
  const ghsaId = overrides.ghsaId ?? "GHSA-aaaa-bbbb-cccc";
  return {
    number: 11,
    ghsaId,
    advisoryIds: ghsaId ? [ghsaId] : [],
    packageName: "lodash",
    ecosystem: "npm",
    severity: "critical",
    summary: "Prototype pollution in lodash",
    htmlUrl: "https://github.com/acme/widget/security/dependabot/11",
    firstPatchedVersion: "4.17.21",
    vulnerableVersionRange: "< 4.17.21",
    ...overrides,
  };
}

function codeScanningAlert(
  overrides: Partial<CodeScanningAlert> = {},
): CodeScanningAlert {
  return {
    number: 42,
    ruleId: "js/zipslip",
    severity: "high",
    description: "Arbitrary file write during archive extraction",
    htmlUrl: "https://github.com/acme/widget/security/code-scanning/42",
    ...overrides,
  };
}

const dependabotResult = (
  alerts: DependabotAlert[],
): DependabotAlertsResult => ({ kind: "alerts", alerts });

const codeScanningResult = (
  alerts: CodeScanningAlert[],
): CodeScanningAlertsResult => ({ kind: "alerts", alerts });

/**
 * gh stub. `--json number` calls are the before/after snapshots; the
 * `--json number,body` call is the fingerprint dedup lookup; `issue create`
 * returns a synthetic issue URL from `createNumbers`.
 */
function makeGhStub(scenario: {
  snapshots?: [number[], number[]];
  dedup?: Array<{ number: number; body: string }>;
  createNumbers?: number[];
  wrapperOpen?: boolean;
  fingerprintFailure?: string;
}): { gh: (args: string[]) => Promise<string>; calls: string[][] } {
  const calls: string[][] = [];
  let snapshotCount = 0;
  let createCount = 0;
  const gh = (args: string[]): Promise<string> => {
    calls.push([...args]);
    if (args[0] === "issue" && args[1] === "create") {
      const nums = scenario.createNumbers ?? [];
      const n = nums[createCount] ?? 999;
      createCount += 1;
      return Promise.resolve(`https://github.com/acme/widget/issues/${n}`);
    }
    const jsonIdx = args.indexOf("--json");
    const jsonField = jsonIdx >= 0 ? args[jsonIdx + 1] : "";
    if (jsonField === "number,title") {
      // Wrapper-open lookup used by shouldFile.
      return Promise.resolve(
        scenario.wrapperOpen
          ? JSON.stringify([{ number: 1, title: ALERT_FEED_ISSUE_TITLE }])
          : "[]",
      );
    }
    if (jsonField === "number") {
      const snap = scenario.snapshots ?? [[], []];
      const result = snapshotCount === 0 ? snap[0] : snap[1];
      snapshotCount += 1;
      return Promise.resolve(
        JSON.stringify(result.map((n) => ({ number: n }))),
      );
    }
    if (jsonField === "number,body") {
      if (scenario.fingerprintFailure) {
        return Promise.reject(new Error(scenario.fingerprintFailure));
      }
      return Promise.resolve(JSON.stringify(scenario.dedup ?? []));
    }
    return Promise.resolve("[]");
  };
  return { gh, calls };
}

function createCalls(calls: string[][]): string[][] {
  return calls.filter((c) => c[0] === "issue" && c[1] === "create");
}

function makeLogger(): Logger {
  const noop = () => {};
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
}

// ---------------------------------------------------------------------------
// Registration + contract
// ---------------------------------------------------------------------------

Deno.test("alert-feed - registered at module load", () => {
  const t = getTemplate("alert-feed");
  assert(t !== undefined);
  assertEquals(t, alertFeedTemplate);
  assert(listTemplates().some((x) => x.name === "alert-feed"));
});

Deno.test("alert-feed - contract flags", () => {
  assertEquals(alertFeedTemplate.cooldownHours, 168);
  assertEquals(alertFeedTemplate.skipMilestone, true);
  assertEquals(alertFeedTemplate.outputLabel, ALERT_FEED_LABEL);
  assertEquals(alertFeedTemplate.requiresStructuredOutput, true);
  assertEquals(
    alertFeedTemplate.buildIssueTitle("acme/widget"),
    ALERT_FEED_ISSUE_TITLE,
  );
});

Deno.test("alert-feed - buildIssueBody matches title and fingerprint", async () => {
  const t = createAlertFeedTemplate({ loadPromptFn: okPrompt });
  const body = await Promise.resolve(
    t.buildIssueBody({
      repo: "acme/widget",
      pickedAt: "2026-07-05T00:00:00Z",
      workerUser: "vibe",
    }),
  );
  assertEquals(t.buildIssueTitle("acme/widget"), ALERT_FEED_ISSUE_TITLE);
  assert(t.matchesIdleTaskBody?.(body) === true);
  assert(ALERT_FEED_BODY_FINGERPRINT.test(body));
  assert(!body.includes("{{"), "expected no raw placeholders");
  assertStringIncludes(body, "🏷️ Filed by idle-task template: `alert-feed`");
});

// ---------------------------------------------------------------------------
// Pure finding assembly
// ---------------------------------------------------------------------------

Deno.test("buildDependabotFinding - carries fingerprint, severity, package", () => {
  const alert = dependabotAlert();
  const finding = buildDependabotFinding("acme/widget", alert);
  assertEquals(
    finding.fingerprint,
    dependabotAlertFingerprint("acme/widget", {
      number: alert.number,
      ghsaId: alert.ghsaId,
    }),
  );
  assertEquals(finding.severity, "critical");
  assertEquals(finding.source, "dependabot");
  assertStringIncludes(finding.title, "[Dependabot]");
  assertStringIncludes(finding.title, "lodash");
  assertStringIncludes(finding.title, "GHSA-aaaa-bbbb-cccc");
});

Deno.test("buildDependabotFinding - renders version range and first patched version", () => {
  const finding = buildDependabotFinding("acme/widget", dependabotAlert());
  assertEquals(finding.detailLines, [
    "**Source:** Dependabot alert",
    "**Severity:** critical",
    "**Package:** lodash (npm)",
    "**Advisory:** GHSA-aaaa-bbbb-cccc",
    "**Vulnerable versions:** < 4.17.21",
    "**First patched version:** 4.17.21",
  ]);
});

Deno.test("buildDependabotFinding - null first patched version says none published", () => {
  const finding = buildDependabotFinding(
    "acme/widget",
    dependabotAlert({ firstPatchedVersion: null }),
  );
  assert(
    finding.detailLines.includes(
      "**First patched version:** none published — track the advisory and recheck; there is no fix to apply yet",
    ),
  );
});

Deno.test("buildDependabotFinding - undefined first patched version says unknown", () => {
  const finding = buildDependabotFinding(
    "acme/widget",
    dependabotAlert({ firstPatchedVersion: undefined }),
  );
  assert(
    finding.detailLines.includes(
      "**First patched version:** unknown — the feed did not report it",
    ),
  );
  assert(
    !finding.detailLines.some((l) => l.includes("none published")),
    "unknown must not be reported as no-fix",
  );
});

Deno.test("buildDependabotFinding - omits Vulnerable versions when range is empty", () => {
  const finding = buildDependabotFinding(
    "acme/widget",
    dependabotAlert({ vulnerableVersionRange: "" }),
  );
  assert(!finding.detailLines.some((l) => l.includes("Vulnerable versions")));
});

Deno.test("buildCodeScanningFinding - carries fingerprint, severity, rule", () => {
  const finding = buildCodeScanningFinding("acme/widget", codeScanningAlert());
  assertEquals(finding.fingerprint, "code-scanning:acme/widget:js/zipslip:42");
  assertEquals(finding.severity, "high");
  assertEquals(finding.source, "code-scanning");
  assertStringIncludes(finding.title, "[Code scanning]");
  assertStringIncludes(finding.title, "js/zipslip");
});

Deno.test("collectAlertFindings - merges both feeds' alerts", () => {
  const collected = collectAlertFindings(
    "acme/widget",
    dependabotResult([dependabotAlert()]),
    codeScanningResult([codeScanningAlert()]),
  );
  assertEquals(collected.findings.length, 2);
  assertEquals(collected.feedNotes.length, 0);
  assertEquals(collected.errors.length, 0);
});

Deno.test("collectAlertFindings - feed-unavailable is a note, not an error", () => {
  const collected = collectAlertFindings(
    "acme/widget",
    { kind: "feed-unavailable", status: 403, reason: "disabled" },
    codeScanningResult([]),
  );
  assertEquals(collected.findings.length, 0);
  assertEquals(collected.errors.length, 0);
  assertEquals(collected.feedNotes.length, 1);
  assertStringIncludes(collected.feedNotes[0]!, "Dependabot feed unavailable");
  assertStringIncludes(collected.feedNotes[0]!, "403");
});

Deno.test("collectAlertFindings - a fetcher error is a hard error", () => {
  const collected = collectAlertFindings(
    "acme/widget",
    { kind: "error", error: "network down" },
    codeScanningResult([codeScanningAlert()]),
  );
  // The other feed's alert still becomes a finding.
  assertEquals(collected.findings.length, 1);
  assertEquals(collected.errors.length, 1);
  assertStringIncludes(collected.errors[0]!, "Dependabot fetch failed");
});

Deno.test("renderAlertFindingBody - embeds the fingerprint marker and url", () => {
  const finding = buildDependabotFinding("acme/widget", dependabotAlert());
  const body = renderAlertFindingBody(finding, "FOOTER");
  assertStringIncludes(body, alertFingerprintMarker(finding.fingerprint));
  assertStringIncludes(body, "Prototype pollution in lodash");
  assertStringIncludes(body, finding.url);
  assertStringIncludes(body, "FOOTER");
});

Deno.test("renderAlertFeedSummary - wording for filed / none / errors", () => {
  assertEquals(renderAlertFeedSummary([]), "no findings");
  assertEquals(
    renderAlertFeedSummary([102, 101]),
    "Alert-feed scan complete. Filed 2 issues: #101, #102",
  );
  const withErr = renderAlertFeedSummary([], [], [
    "Dependabot fetch failed: x",
  ]);
  assertStringIncludes(withErr, "no findings");
  assertStringIncludes(withErr, "Fetcher errors:");
});

// ---------------------------------------------------------------------------
// runTask — alerts present → one issue per alert
// ---------------------------------------------------------------------------

Deno.test("alert-feed runTask - high/critical alerts present → one issue per alert filed", async () => {
  const { gh, calls } = makeGhStub({
    snapshots: [[], [101, 102]],
    createNumbers: [101, 102],
  });
  const t = createAlertFeedTemplate({
    ghCommandFn: gh,
    ensureLabelFn: okLabel,
    fetchDependabotAlertsFn: () =>
      Promise.resolve(dependabotResult([dependabotAlert()])),
    fetchCodeScanningAlertsFn: () =>
      Promise.resolve(codeScanningResult([codeScanningAlert()])),
  });

  const result = await t.runTask({
    repo: "acme/widget",
    workDir: "/tmp",
    idleTaskIssueNumber: 7,
  });

  assertEquals(result.ok, true);
  assertStringIncludes(result.summary, "Filed 2 issues: #101, #102");

  const creates = createCalls(calls);
  assertEquals(creates.length, 2);
  for (const c of creates) {
    assert(c.includes(ALERT_FEED_LABEL), "each issue carries alert-feed label");
    // One of the severity labels is present.
    assert(
      c.includes("severity:critical") || c.includes("severity:high"),
      "each issue carries a severity label",
    );
  }
});

// ---------------------------------------------------------------------------
// runTask — zero alerts → nothing filed
// ---------------------------------------------------------------------------

Deno.test("alert-feed runTask - zero alerts → no findings, nothing filed", async () => {
  const { gh, calls } = makeGhStub({ snapshots: [[], []] });
  const t = createAlertFeedTemplate({
    ghCommandFn: gh,
    ensureLabelFn: okLabel,
    fetchDependabotAlertsFn: () => Promise.resolve(dependabotResult([])),
    fetchCodeScanningAlertsFn: () => Promise.resolve(codeScanningResult([])),
  });

  const result = await t.runTask({
    repo: "acme/widget",
    workDir: "/tmp",
    idleTaskIssueNumber: 7,
  });

  assertEquals(result.ok, true);
  assertEquals(result.summary, "no findings");
  assertEquals(createCalls(calls).length, 0);
});

// ---------------------------------------------------------------------------
// runTask — dedup skips a known-open alert
// ---------------------------------------------------------------------------

Deno.test("alert-feed runTask - alert already in known-open list is skipped", async () => {
  const alert = dependabotAlert();
  const fingerprint = dependabotAlertFingerprint("acme/widget", {
    number: alert.number,
    ghsaId: alert.ghsaId,
  });
  const { gh, calls } = makeGhStub({
    snapshots: [[55], [55]],
    // The dedup lookup returns an open issue already carrying this fingerprint.
    dedup: [{ number: 55, body: alertFingerprintMarker(fingerprint) }],
  });
  const t = createAlertFeedTemplate({
    ghCommandFn: gh,
    ensureLabelFn: okLabel,
    fetchDependabotAlertsFn: () => Promise.resolve(dependabotResult([alert])),
    fetchCodeScanningAlertsFn: () => Promise.resolve(codeScanningResult([])),
  });

  const result = await t.runTask({
    repo: "acme/widget",
    workDir: "/tmp",
    idleTaskIssueNumber: 7,
  });

  assertEquals(result.ok, true);
  assertEquals(result.summary, "no findings");
  assertEquals(createCalls(calls).length, 0, "dedup must skip the filing");
});

// ---------------------------------------------------------------------------
// runTask — fail-loud on a fetcher error
// ---------------------------------------------------------------------------

Deno.test("alert-feed runTask - a fetcher error forces ok:false (fail-loud)", async () => {
  const { gh } = makeGhStub({ snapshots: [[], []] });
  const t = createAlertFeedTemplate({
    ghCommandFn: gh,
    ensureLabelFn: okLabel,
    fetchDependabotAlertsFn: () =>
      Promise.resolve({ kind: "error", error: "network down" }),
    fetchCodeScanningAlertsFn: () => Promise.resolve(codeScanningResult([])),
  });

  const result = await t.runTask({
    repo: "acme/widget",
    workDir: "/tmp",
    idleTaskIssueNumber: 7,
  });

  assertEquals(result.ok, false);
  assertStringIncludes(result.summary, "Fetcher errors:");
  assertStringIncludes(result.summary, "network down");
});

// ---------------------------------------------------------------------------
// runTask — feed-unavailable is non-fatal
// ---------------------------------------------------------------------------

Deno.test("alert-feed runTask - feed-unavailable is a non-fatal note", async () => {
  const { gh, calls } = makeGhStub({ snapshots: [[], []] });
  const t = createAlertFeedTemplate({
    ghCommandFn: gh,
    ensureLabelFn: okLabel,
    fetchDependabotAlertsFn: () =>
      Promise.resolve({ kind: "feed-unavailable", status: 404, reason: "off" }),
    fetchCodeScanningAlertsFn: () => Promise.resolve(codeScanningResult([])),
  });

  const result = await t.runTask({
    repo: "acme/widget",
    workDir: "/tmp",
    idleTaskIssueNumber: 7,
  });

  assertEquals(result.ok, true);
  assertStringIncludes(result.summary, "Feed notes:");
  assertStringIncludes(result.summary, "Dependabot feed unavailable");
  assertEquals(createCalls(calls).length, 0);
});

// ---------------------------------------------------------------------------
// Claim handler dispatch
// ---------------------------------------------------------------------------

Deno.test("alert-feed - claim handler dispatches wrapper to runTask", async () => {
  const { gh } = makeGhStub({ snapshots: [[], []] });
  const template = createAlertFeedTemplate({
    ghCommandFn: gh,
    ensureLabelFn: okLabel,
    fetchDependabotAlertsFn: () => Promise.resolve(dependabotResult([])),
    fetchCodeScanningAlertsFn: () => Promise.resolve(codeScanningResult([])),
  });
  const deps: HandleIdleTaskIssueDeps = {
    logger: makeLogger(),
    listTemplatesFn: () => [template],
  };

  const result = await handleIdleTaskIssue({
    repo: "acme/widget",
    issueNumber: 7,
    issueTitle: ALERT_FEED_ISSUE_TITLE,
    issueLabels: ["idle-task"],
    issueBody: "",
    workDir: "/tmp/widget",
  }, deps);

  assertEquals(result.handled, true);
  assertEquals(result.ok, true);
  assertEquals(result.summary, "no findings");
});

// ---------------------------------------------------------------------------
// Advisory-lifecycle dedup (Issue #5717)
// ---------------------------------------------------------------------------

const REPO = "acme/widget";
const OTHER_REPO = "acme/other";

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  author: string;
}

/**
 * Stateful fake of the `gh issue` boundary. It accepts only the `create` and
 * `list` shapes the worker uses, refuses anything else (an unknown repo, flag
 * or JSON field throws, as `gh` would), stores every created issue per
 * repository, and derives every list answer from that stored state, honouring
 * `--label` and `--limit`.
 */
function makeIssueStore(opts: {
  issues?: FakeIssue[];
  /** Fail any listing that asks for the `author` field (the tracker listing). */
  failAuthorListing?: string;
} = {}): {
  gh: (args: string[]) => Promise<string>;
  issuesIn: (repo: string) => FakeIssue[];
} {
  const repos = new Map<string, FakeIssue[]>([
    [REPO, [...(opts.issues ?? [])]],
    [OTHER_REPO, []],
  ]);
  const flags = (args: string[], from: number) => {
    const out = new Map<string, string[]>();
    for (let i = from; i < args.length; i += 2) {
      const flag = args[i]!;
      const value = args[i + 1];
      if (!flag.startsWith("--") || value === undefined) {
        throw new Error(`fake gh: malformed arguments ${args.join(" ")}`);
      }
      out.set(flag, [...(out.get(flag) ?? []), value]);
    }
    return out;
  };
  const one = (f: Map<string, string[]>, name: string): string => {
    const v = f.get(name);
    if (v === undefined || v.length !== 1) {
      throw new Error(`fake gh: expected exactly one ${name}`);
    }
    return v[0]!;
  };
  const repoOf = (name: string): FakeIssue[] => {
    const issues = repos.get(name);
    if (issues === undefined) {
      throw new Error(`fake gh: Could not resolve to a Repository ${name}`);
    }
    return issues;
  };
  const gh = (args: string[]): Promise<string> => {
    try {
      if (args[0] !== "issue") throw new Error(`fake gh: ${args.join(" ")}`);
      const f = flags(args, 2);
      if (args[1] === "create") {
        const issues = repoOf(one(f, "--repo"));
        const title = one(f, "--title");
        const body = one(f, "--body");
        if (title.trim() === "" || body.trim() === "") {
          throw new Error("fake gh: title and body are required");
        }
        const known = new Set(["--repo", "--title", "--body", "--label"]);
        for (const name of f.keys()) {
          if (!known.has(name)) {
            throw new Error(`fake gh: unknown flag ${name}`);
          }
        }
        const all = [...repos.values()].flat();
        const number = Math.max(899, ...all.map((i) => i.number)) + 1;
        issues.push({
          number,
          title,
          body,
          labels: f.get("--label") ?? [],
          author: "github-actions[bot]",
        });
        return Promise.resolve(
          `https://github.com/${one(f, "--repo")}/issues/${number}`,
        );
      }
      if (args[1] === "list") {
        const issues = repoOf(one(f, "--repo"));
        if (one(f, "--state") !== "open") {
          throw new Error("fake gh: only open listings are supported");
        }
        const fields = one(f, "--json").split(",");
        const limit = Number(one(f, "--limit"));
        const label = f.get("--label")?.[0];
        if (
          opts.failAuthorListing !== undefined && fields.includes("author")
        ) {
          throw new Error(opts.failAuthorListing);
        }
        const project = (i: FakeIssue) =>
          Object.fromEntries(fields.map((field) => {
            switch (field) {
              case "number":
                return [field, i.number];
              case "title":
                return [field, i.title];
              case "body":
                return [field, i.body];
              case "author":
                return [field, { login: i.author }];
              case "createdAt":
                return [field, "2026-12-01T00:00:00Z"];
              case "labels":
                return [field, i.labels.map((name) => ({ name }))];
              default:
                throw new Error(`fake gh: unknown JSON field ${field}`);
            }
          }));
        return Promise.resolve(JSON.stringify(
          issues
            .filter((i) => label === undefined || i.labels.includes(label))
            .slice(0, limit)
            .map(project),
        ));
      }
      throw new Error(`fake gh: unsupported command ${args.join(" ")}`);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return { gh, issuesIn: (repo) => repoOf(repo) };
}

function trackerIssue(
  number: number,
  author: string,
  key: string,
  aliases: string[],
): FakeIssue {
  return {
    number,
    title: `Advisory ${key}`,
    body: renderTrackingMarker({
      dependencyKey: key,
      aliases,
      state: "actionable",
      firstSeen: "2026-12-01T00:00:00.000Z",
      recheckAt: null,
    }) + "\n- Advisory aliases: tracked",
    labels: [],
    author,
  };
}

async function runLifecycle(
  alerts: DependabotAlert[],
  store: Parameters<typeof makeIssueStore>[0] = {},
  fleetAuthors: string[] = [],
) {
  const fake = makeIssueStore(store);
  const t = createAlertFeedTemplate({
    dedupAuthors: { fleetAuthors },
    ghCommandFn: fake.gh,
    loadPromptFn: okPrompt,
    ensureLabelFn: okLabel,
    fetchDependabotAlertsFn: () => Promise.resolve(dependabotResult(alerts)),
    fetchCodeScanningAlertsFn: () => Promise.resolve(codeScanningResult([])),
  });
  const result = await t.runTask({
    repo: REPO,
    workDir: "/tmp/work",
    idleTaskIssueNumber: 1,
  });
  const alertIssues = fake.issuesIn(REPO).filter((i) =>
    i.labels.includes(ALERT_FEED_LABEL)
  );
  return { result, fake, alertIssues };
}

Deno.test("alert-feed lifecycle dedup - skips a tracked advisory, files the rest", async () => {
  const { result, fake, alertIssues } = await runLifecycle(
    [
      dependabotAlert({ number: 1, ghsaId: "GHSA-2222-3333-4444" }),
      dependabotAlert({ number: 2, ghsaId: "GHSA-5555-6666-7777" }),
    ],
    {
      issues: [
        trackerIssue(77, "github-actions[bot]", "npm:lodash", [
          "GHSA-2222-3333-4444",
        ]),
      ],
    },
  );
  assertEquals(result.ok, true);
  assertStringIncludes(result.summary, "already tracked by advisory issue #77");
  // Only the untracked advisory was filed, in the affected repository.
  assertEquals(alertIssues.length, 1);
  const filed = alertIssues[0]!;
  assertStringIncludes(filed.title + filed.body, "GHSA-5555-6666-7777");
  assert(!(filed.title + filed.body).includes("GHSA-2222-3333-4444"));
  assertEquals(
    [...filed.labels].sort(),
    [ALERT_FEED_LABEL, "severity:critical"],
  );
  assertStringIncludes(result.summary, `#${filed.number}`);
  assertEquals(
    fake.issuesIn(REPO).map((i) => i.number).sort((a, b) => a - b),
    [77, filed.number],
  );
  assertEquals(fake.issuesIn(OTHER_REPO), []);
});

Deno.test("alert-feed lifecycle dedup trusts configured sibling writers", async () => {
  const { result, alertIssues } = await runLifecycle(
    [dependabotAlert({ ghsaId: "GHSA-2222-3333-4444" })],
    {
      issues: [
        trackerIssue(77, "release-bot", "npm:lodash", ["GHSA-2222-3333-4444"]),
      ],
    },
    ["ReLeAsE-bot"],
  );
  assertEquals(result.ok, true);
  assertEquals(alertIssues.length, 0);
  assertStringIncludes(result.summary, "already tracked by advisory issue #77");
});

Deno.test("alert-feed lifecycle dedup - an untrusted tracker author does not suppress", async () => {
  const { result, alertIssues } = await runLifecycle(
    [dependabotAlert({ ghsaId: "GHSA-2222-3333-4444" })],
    {
      issues: [
        trackerIssue(77, "mallory", "npm:lodash", ["GHSA-2222-3333-4444"]),
      ],
    },
  );
  assertEquals(result.ok, true);
  assertEquals(alertIssues.length, 1);
  assertStringIncludes(
    alertIssues[0]!.title + alertIssues[0]!.body,
    "GHSA-2222-3333-4444",
  );
});

Deno.test("alert-feed lifecycle dedup - a different package does not suppress", async () => {
  const { result, alertIssues } = await runLifecycle(
    [dependabotAlert({ ghsaId: "GHSA-2222-3333-4444" })],
    {
      issues: [
        trackerIssue(77, "github-actions[bot]", "npm:other", [
          "GHSA-2222-3333-4444",
        ]),
      ],
    },
  );
  assertEquals(result.ok, true);
  assertEquals(alertIssues.length, 1);
  assertStringIncludes(
    alertIssues[0]!.title + alertIssues[0]!.body,
    "GHSA-2222-3333-4444",
  );
});

Deno.test("alert-feed lifecycle dedup - rust alerts match crates.io trackers", async () => {
  const { result, fake, alertIssues } = await runLifecycle(
    [dependabotAlert({
      ghsaId: "GHSA-2222-3333-4444",
      ecosystem: "rust",
      packageName: "serde",
    })],
    {
      issues: [
        trackerIssue(12, "app/github-actions", "crates.io:serde", [
          "GHSA-2222-3333-4444",
        ]),
      ],
    },
  );
  assertEquals(result.ok, true);
  assertStringIncludes(result.summary, "already tracked by advisory issue #12");
  assertEquals(alertIssues, []);
  assertEquals(fake.issuesIn(REPO).map((i) => i.number), [12]);
});

Deno.test("alert-feed lifecycle dedup - a failed listing fails closed", async () => {
  const { result, fake } = await runLifecycle(
    [dependabotAlert({ ghsaId: "GHSA-2222-3333-4444" })],
    { failAuthorListing: "HTTP 502: Bad Gateway" },
  );
  assertEquals(result.ok, false);
  assertStringIncludes(result.summary, "HTTP 502: Bad Gateway");
  assertEquals(fake.issuesIn(REPO), []);
  assertEquals(fake.issuesIn(OTHER_REPO), []);
});

Deno.test("alert-feed lifecycle dedup - a full listing page fails closed", async () => {
  const full: FakeIssue[] = Array.from({ length: 1000 }, (_, i) => ({
    number: i + 1,
    title: `Issue ${i + 1}`,
    body: "",
    labels: [],
    author: "someone",
  }));
  const { result, fake } = await runLifecycle(
    [dependabotAlert({ ghsaId: "GHSA-2222-3333-4444" })],
    { issues: full },
  );
  assertEquals(result.ok, false);
  assertStringIncludes(result.summary, "may be truncated");
  assertEquals(fake.issuesIn(REPO).length, 1000);
});

Deno.test("alert-feed lifecycle dedup - an untracked ecosystem is filed even when the listing is unreadable", async () => {
  const { result, fake, alertIssues } = await runLifecycle(
    [dependabotAlert({
      ecosystem: "pip",
      packageName: "requests",
      ghsaId: "GHSA-2222-3333-4444",
    })],
    { failAuthorListing: "HTTP 502: Bad Gateway" },
  );
  assertEquals(result.ok, true);
  assertEquals(alertIssues.length, 1);
  assertStringIncludes(
    alertIssues[0]!.title + alertIssues[0]!.body,
    "requests",
  );
  assertEquals(fake.issuesIn(OTHER_REPO), []);
});

Deno.test("alert-feed lifecycle dedup - an unrecognised advisory id is filed even when the listing is unreadable", async () => {
  const { result, alertIssues } = await runLifecycle(
    [dependabotAlert({ ghsaId: "GHSA-aaaa-bbbb-cccc" })],
    { failAuthorListing: "HTTP 502: Bad Gateway" },
  );
  assertEquals(result.ok, true);
  assertEquals(alertIssues.length, 1);
  assertStringIncludes(alertIssues[0]!.title + alertIssues[0]!.body, "lodash");
});

Deno.test("alert-feed lifecycle dedup - a listing just under the page limit is trusted", async () => {
  const issues: FakeIssue[] = Array.from({ length: 998 }, (_, i) => ({
    number: i + 1,
    title: `Issue ${i + 1}`,
    body: "plain body",
    labels: [],
    author: "github-actions[bot]",
  }));
  issues.push(
    trackerIssue(2000, "github-actions[bot]", "npm:lodash", [
      "GHSA-2222-3333-4444",
    ]),
  );
  const { result, alertIssues } = await runLifecycle(
    [dependabotAlert({ ghsaId: "GHSA-2222-3333-4444" })],
    { issues },
  );
  assertEquals(result.ok, true);
  assertStringIncludes(result.summary, "#2000");
  assertEquals(alertIssues, []);
});

Deno.test("alert-feed lifecycle dedup - advisory ids match case-insensitively", async () => {
  const { result, alertIssues } = await runLifecycle(
    [dependabotAlert({ number: 3, ghsaId: "GHSA-CFGH-JMPQ-RVWX" })],
    {
      issues: [
        trackerIssue(31, "github-actions[bot]", "npm:lodash", [
          "GHSA-cfgh-jmpq-rvwx",
        ]),
      ],
    },
  );
  assertEquals(result.ok, true);
  assertStringIncludes(result.summary, "already tracked by advisory issue #31");
  assertEquals(alertIssues, []);
});

Deno.test("alert-feed lifecycle dedup - a CVE-only tracker suppresses the alert", async () => {
  const { result, alertIssues } = await runLifecycle(
    [
      dependabotAlert({
        number: 1,
        ecosystem: "rust",
        packageName: "serde",
        ghsaId: "GHSA-2222-3333-4444",
        advisoryIds: ["GHSA-2222-3333-4444", "CVE-2026-1234"],
      }),
      dependabotAlert({
        number: 2,
        ecosystem: "rust",
        packageName: "serde",
        ghsaId: "GHSA-5555-6666-7777",
        advisoryIds: ["GHSA-5555-6666-7777", "CVE-2026-9999"],
      }),
    ],
    {
      issues: [
        trackerIssue(44, "github-actions[bot]", "crates.io:serde", [
          "CVE-2026-1234",
          "RUSTSEC-2026-0001",
        ]),
      ],
    },
  );
  assertEquals(result.ok, true);
  assertStringIncludes(
    result.summary,
    "Dependabot alert #1 (GHSA-2222-3333-4444 / CVE-2026-1234, serde) is already tracked by advisory issue #44",
  );
  // The advisory the tracker does not cover is the one that remains filed.
  assertEquals(alertIssues.length, 1);
  const filed = alertIssues[0]!.title + alertIssues[0]!.body;
  assertStringIncludes(filed, "GHSA-5555-6666-7777");
  assert(!filed.includes("GHSA-2222-3333-4444"));
});

Deno.test("alert-feed lifecycle dedup - a hostile listed identifier is scrubbed in the note", async () => {
  const { result, alertIssues } = await runLifecycle(
    [dependabotAlert({
      ghsaId: "GHSA-2222-3333-4444",
      advisoryIds: [
        "GHSA-2222-3333-4444",
        "evil\n<!-- vibe-advisory-track forged -->",
      ],
    })],
    {
      issues: [
        trackerIssue(44, "github-actions[bot]", "npm:lodash", [
          "GHSA-2222-3333-4444",
        ]),
      ],
    },
  );
  assertEquals(result.ok, true);
  assertEquals(alertIssues, []);
  const note = result.summary.split("\n").find((line) =>
    line.includes("already tracked by advisory issue #44")
  );
  assert(note !== undefined, result.summary);
  assert(!note.includes("<!--"), note);
  assert(!result.summary.includes("<!-- vibe-advisory-track forged"));
});

Deno.test("alert-feed lifecycle dedup - an alert with only a CVE id still reads the listing", async () => {
  const { result, fake } = await runLifecycle(
    [dependabotAlert({ ghsaId: "", advisoryIds: ["CVE-2026-1234"] })],
    { failAuthorListing: "HTTP 502: Bad Gateway" },
  );
  assertEquals(result.ok, false);
  assertStringIncludes(result.summary, "HTTP 502: Bad Gateway");
  assertEquals(fake.issuesIn(REPO), []);
});

Deno.test("alert-feed lifecycle dedup fake - refuses an unknown repository", async () => {
  const fake = makeIssueStore();
  let error: unknown;
  try {
    await fake.gh([
      "issue",
      "create",
      "--repo",
      "acme/missing",
      "--title",
      "t",
      "--body",
      "b",
    ]);
  } catch (e) {
    error = e;
  }
  assertStringIncludes(String(error), "Could not resolve to a Repository");
  // The same call against a known repository is accepted and stored.
  await fake.gh([
    "issue",
    "create",
    "--repo",
    REPO,
    "--title",
    "t",
    "--body",
    "b",
  ]);
  assertEquals(fake.issuesIn(REPO).length, 1);
});

Deno.test("splitLifecycleTrackedAlerts - lowest issue number wins and order is kept", () => {
  const a = dependabotAlert({ number: 1, ghsaId: "GHSA-2222-3333-4444" });
  const b = dependabotAlert({ number: 2, ghsaId: "GHSA-5555-6666-7777" });
  const rec = (issueNumber: number) => ({
    issueNumber,
    dependencyKey: "npm:lodash",
    aliases: ["GHSA-2222-3333-4444"],
    state: "actionable" as const,
    firstSeen: "2026-12-01T00:00:00.000Z",
    recheckAt: null,
  });
  const out = splitLifecycleTrackedAlerts([a, b], [rec(9), rec(4)]);
  assertEquals(out.untracked, [b]);
  assertEquals(out.trackedBy, [{ alert: a, issueNumber: 4 }]);
});

Deno.test("low and medium dependency alerts retain their severity when filed", async () => {
  const feed = await fetchDependabotAlerts(
    REPO,
    () =>
      Promise.resolve(JSON.stringify([
        {
          number: 1,
          security_advisory: {
            ghsa_id: "GHSA-2222-3333-4444",
            severity: "low",
          },
          security_vulnerability: {
            package: { name: "lodash", ecosystem: "npm" },
            first_patched_version: null,
          },
        },
        {
          number: 2,
          security_advisory: {
            ghsa_id: "GHSA-5555-6666-7777",
            severity: "medium",
          },
          security_vulnerability: {
            package: { name: "lodash", ecosystem: "npm" },
            first_patched_version: null,
          },
        },
      ])),
  );
  assertEquals(feed.kind, "alerts");
  if (feed.kind !== "alerts") throw new Error("expected alerts");
  const { result, alertIssues } = await runLifecycle(feed.alerts);
  assertEquals(result.ok, true);
  assertEquals(alertIssues.length, 2);
  assertEquals(
    alertIssues.map((i) => i.labels.filter((l) => l.startsWith("severity:"))),
    [["severity:low"], ["severity:medium"]],
  );
  assertStringIncludes(alertIssues[0]!.body, "**Severity:** low");
  assertStringIncludes(alertIssues[1]!.body, "**Severity:** medium");
});

Deno.test("alert-feed issue-write failures fail the run with the cause", async () => {
  const { gh } = makeGhStub({ snapshots: [[], []] });
  const template = createAlertFeedTemplate({
    ghCommandFn: (args) =>
      args[0] === "issue" && args[1] === "create"
        ? Promise.reject(new Error("Resource not accessible by integration"))
        : gh(args),
    ensureLabelFn: okLabel,
    fetchDependabotAlertsFn: () =>
      Promise.resolve(dependabotResult([dependabotAlert()])),
    fetchCodeScanningAlertsFn: () => Promise.resolve(codeScanningResult([])),
  });
  const result = await template.runTask({
    repo: REPO,
    workDir: "/unused",
    idleTaskIssueNumber: 1,
  });
  assertEquals(result.ok, false);
  assertStringIncludes(
    result.summary,
    "Resource not accessible by integration",
  );
});

for (
  const [suffix, expected] of [[
    `${"9".repeat(100_000)}x`,
    "no valid issue URL",
  ], ["9".repeat(100_000), "invalid issue number"]] as const
) {
  Deno.test(`an unconfirmed issue URL fails filing (${expected})`, async () => {
    const { gh } = makeGhStub({ snapshots: [[], []] });
    const template = createAlertFeedTemplate({
      ghCommandFn: (args) =>
        args[0] === "issue" && args[1] === "create"
          ? Promise.resolve(`https://github.com/acme/widget/issues/${suffix}`)
          : gh(args),
      ensureLabelFn: okLabel,
      fetchDependabotAlertsFn: () =>
        Promise.resolve(dependabotResult([dependabotAlert()])),
      fetchCodeScanningAlertsFn: () => Promise.resolve(codeScanningResult([])),
    });
    const result = await template.runTask({
      repo: REPO,
      workDir: "/unused",
      idleTaskIssueNumber: 1,
    });
    assertEquals(result.ok, false);
    assertStringIncludes(result.summary, expected);
  });
}

Deno.test("alert-feed - unreadable fingerprint history refuses filing and recovers on a successful read", async () => {
  for (const fingerprintFailure of ["HTTP 502: Bad Gateway", undefined]) {
    const fake = makeGhStub({
      fingerprintFailure,
      snapshots: [[], [99]],
      createNumbers: [99],
    });
    const template = createAlertFeedTemplate({
      ghCommandFn: fake.gh,
      ensureLabelFn: okLabel,
      loadPromptFn: okPrompt,
      fetchDependabotAlertsFn: () => Promise.resolve(dependabotResult([])),
      fetchCodeScanningAlertsFn: () =>
        Promise.resolve(codeScanningResult([codeScanningAlert()])),
    });
    const result = await template.runTask({
      repo: REPO,
      workDir: "/unused",
      idleTaskIssueNumber: 1,
    });
    assertEquals(result.ok, fingerprintFailure === undefined);
    if (fingerprintFailure) {
      assertStringIncludes(result.summary, "Alert feed failed:");
      assertStringIncludes(result.summary, fingerprintFailure);
      assertEquals(createCalls(fake.calls), []);
    } else {
      assertEquals(createCalls(fake.calls).length, 1);
      assertStringIncludes(result.summary, "#99");
    }
  }
});
