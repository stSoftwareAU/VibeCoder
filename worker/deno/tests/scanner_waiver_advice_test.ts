/**
 * Tests for the waiver advice the five workflow pre-filers put in their
 * suggested fixes (Issue #6210).
 *
 * Those fixes say a human must commit an in-source `best-practice-ignore`
 * marker, because the worker cannot waive a finding. Each table row scans a
 * real fixture, takes the marker the advice offers (placeholders filled in),
 * inserts it above the cited line and checks three outcomes:
 *   (a) a human's marker, blamed on that human, waives the finding;
 *   (b) a marker the worker signs with its own login does not;
 *   (c) a marker that names a human but was committed by the worker does not.
 *
 * Every test calls the real exported scan functions against in-memory
 * fixtures — no filesystem, no network. Uses @std/assert.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import {
  _resetSuppressionAuthorAllowlist,
  _resetSuppressionCommitAuthors,
  _resetSuppressionFleetLogins,
  setSuppressionAuthorAllowlist,
  setSuppressionFleetLogins,
} from "../lib/suppression_comments.ts";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { scanSecretExfiltration } from "../lib/secret_exfiltration_scanner.ts";
import { scanArtifactUploads } from "../lib/artifact_upload_scanner.ts";
import { scanCiInstallPins } from "../lib/ci_install_pin_scanner.ts";
import {
  scanCheckoutPersistCredentials,
} from "../lib/checkout_persist_credentials_scanner.ts";
import {
  scanDeploySecretEnvironments,
} from "../lib/deploy_secret_environment_scanner.ts";
import type { EnvironmentBranchStatus } from "../lib/deploy_environment_policy.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

/** The sentence every waiver advice carries (Issue #6210). */
const WORKER_CANNOT_WAIVE = "The worker cannot waive this finding";

/** Backticked markers in a suggested fix, e.g. `# best-practice-ignore: …`. */
const BACKTICKED_MARKER = /`(# best-practice-ignore: [^`]+)`/g;

/** The human who commits the marker and is blamed for its line. */
const HUMAN = "nigel";
/** The fleet worker's own login. */
const WORKER = "VibeCoderST";

const CI_PATH = ".github/workflows/ci.yml";

/** Parse YAML, or `null` when it does not parse (as the scanners expect). */
function parseOrNull(rawText: string): unknown {
  try {
    return parseYaml(rawText);
  } catch {
    return null;
  }
}

function wf(path: string, rawText: string): WorkflowFile {
  return { path, rawText, parsed: parseOrNull(rawText), kind: "workflow" };
}

/** A minimal workflow whose single job has the given step lines. */
function workflow(steps: readonly string[]): WorkflowFile {
  return wf(
    CI_PATH,
    [
      "name: CI",
      "on: push",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      ...steps,
      "",
    ].join("\n"),
  );
}

/** The part of a finding the waiver advice is read from. */
interface AdviceFinding {
  readonly suggestedFix: string;
  readonly lines: number;
}

interface AdviceCase {
  /** Test name, after the shared prefix. */
  readonly name: string;
  /** The fixture the scanner reads. */
  readonly file: WorkflowFile;
  /** The real exported scan function, with its default options. */
  readonly scan: (files: readonly WorkflowFile[]) => readonly AdviceFinding[];
  /** Set for the unparsed-YAML finding: the marker must stay on line 1. */
  readonly unparsed?: true;
}

const DEPLOY_STATUSES: ReadonlyMap<string, EnvironmentBranchStatus> = new Map([
  ["production", "default-branch-only"],
]);

const CASES: readonly AdviceCase[] = [
  {
    name: "secret_exfiltration_scanner: encoded secret output",
    file: workflow(['      - run: echo "${{ secrets.T }}" | base64']),
    scan: (files) => scanSecretExfiltration(files),
  },
  {
    name: "secret_exfiltration_scanner: unparsed YAML file",
    file: wf(".github/workflows/bad.yml", "jobs: [\n  nothing\n"),
    scan: (files) => scanSecretExfiltration(files),
    unparsed: true,
  },
  {
    name: "artifact_upload_scanner: whole-workspace upload",
    file: workflow([
      "      - uses: actions/upload-artifact@v4",
      "        with:",
      "          path: .",
    ]),
    scan: (files) => scanArtifactUploads(files),
  },
  {
    name: "ci_install_pin_scanner: npm global install",
    file: workflow(["      - run: npm install -g pa11y-ci"]),
    scan: (files) => scanCiInstallPins(files),
  },
  {
    name: "ci_install_pin_scanner: registry cargo install",
    file: workflow(["      - run: cargo install cargo-audit"]),
    scan: (files) => scanCiInstallPins(files),
  },
  {
    name: "ci_install_pin_scanner: git cargo install without --locked",
    file: workflow([
      "      - run: cargo install --git https://example.com/x cargo-x",
    ]),
    scan: (files) => scanCiInstallPins(files),
  },
  {
    name: "checkout_persist_credentials_scanner: checkout persists token",
    file: workflow([
      "      - uses: actions/checkout@v4",
      "      - run: deno test",
    ]),
    scan: (files) => scanCheckoutPersistCredentials(files),
  },
  {
    name: "deploy_secret_environment_scanner: job without Environment",
    file: wf(
      ".github/workflows/release.yml",
      [
        "name: Release",
        "on:",
        "  push:",
        "    branches: [main]",
        "jobs:",
        "  publish:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: npm publish",
        "        env:",
        "          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}",
        "",
      ].join("\n"),
    ),
    scan: (files) =>
      scanDeploySecretEnvironments(files, {
        environmentStatuses: DEPLOY_STATUSES,
      }),
  },
];

/** The one marker the advice offers, failing if there is not exactly one. */
function markerIn(suggestedFix: string): string {
  const markers = [...suggestedFix.matchAll(BACKTICKED_MARKER)].map((m) =>
    m[1]!
  );
  assertEquals(
    markers.length,
    1,
    `expected exactly one marker in: ${suggestedFix}`,
  );
  return markers[0]!;
}

/** Fill the advice's placeholders the way a human would. */
function fillPlaceholders(marker: string, login: string): string {
  return marker
    .replaceAll("<login>", login)
    .replaceAll("<YYYY-MM-DD>", "2099-12-31")
    .replaceAll("<reason>", "reviewed");
}

/**
 * Insert `markerText` directly above line `line`, with that line's
 * indentation, and blame the new marker line on `blamed`.
 */
function withMarker(
  file: WorkflowFile,
  line: number,
  markerText: string,
  blamed: string,
): WorkflowFile {
  const lines = file.rawText.split("\n");
  const indent = /^\s*/.exec(lines[line - 1] ?? "")?.[0] ?? "";
  lines.splice(line - 1, 0, indent + markerText);
  const rawText = lines.join("\n");
  return {
    ...file,
    rawText,
    parsed: parseOrNull(rawText),
    lineAuthors: { [line]: blamed },
  };
}

for (const c of CASES) {
  Deno.test(`Issue #6210 waiver advice - ${c.name}`, () => {
    const findings = c.scan([c.file]);
    assertEquals(findings.length, 1);
    const finding = findings[0]!;
    const marker = markerIn(finding.suggestedFix);

    if (c.unparsed) assertEquals(finding.lines, 1);
    const markedFile = (author: string, blamed: string): WorkflowFile => {
      const marked = withMarker(
        c.file,
        finding.lines,
        fillPlaceholders(marker, author),
        blamed,
      );
      if (c.unparsed) {
        assertEquals(marked.parsed, null, "unparsed file must stay unparsed");
        assertEquals(marked.rawText.split("\n")[0]?.startsWith("#"), true);
      }
      return marked;
    };

    try {
      setSuppressionAuthorAllowlist([HUMAN, WORKER]);
      setSuppressionFleetLogins([WORKER]);

      // (a) a human commits the marker and git blame agrees with them.
      assertEquals(
        c.scan([markedFile(HUMAN, HUMAN)]),
        [],
        "a human's marker should waive the finding",
      );

      // (b) the worker signs the marker with its own login.
      assertEquals(
        c.scan([markedFile(WORKER, WORKER)]).length,
        1,
        "a marker the worker signs must not waive the finding",
      );

      // (c) the worker names the human, but blame shows the worker committed.
      assertEquals(
        c.scan([markedFile(HUMAN, WORKER)]).length,
        1,
        "a marker the worker commits must not waive the finding",
      );
    } finally {
      _resetSuppressionAuthorAllowlist();
      _resetSuppressionFleetLogins();
      _resetSuppressionCommitAuthors();
    }

    // Last, so against the old advice the marker rejection above fails first.
    assertStringIncludes(finding.suggestedFix, WORKER_CANNOT_WAIVE);
  });
}
