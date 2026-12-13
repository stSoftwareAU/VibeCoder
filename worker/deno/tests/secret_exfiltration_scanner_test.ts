/**
 * Tests for secret_exfiltration_scanner.ts — native secret-exfiltration
 * pre-filer for the github-actions-audit template (Issue #5863).
 *
 * Every test calls the real scanner functions against in-memory fixtures —
 * no filesystem, no network.
 */

import {
  _resetSuppressionAuthorAllowlist as _clearSuppressionAllowlist,
  _resetSuppressionCommitAuthors as _clearSuppressionCommitAuthors,
  setSuppressionAuthorAllowlist as _setSuppressionAllowlist,
  setSuppressionCommitAuthors as _setSuppressionCommitAuthors,
} from "../lib/suppression_comments.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import {
  scanSecretExfiltration,
  secretEnvVars,
} from "../lib/secret_exfiltration_scanner.ts";
import {
  encodedSecretCommand,
  envDataUploadReason,
  secretWrittenFiles,
} from "../lib/secret_exposure_text.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

function wf(path: string, rawText: string): WorkflowFile {
  let parsed: unknown = null;
  try {
    parsed = parseYaml(rawText);
  } catch {
    parsed = null;
  }
  return { path, rawText, parsed, kind: "workflow" };
}

/** Wrap a steps block (already indented 6 spaces) in a minimal workflow. */
function workflow(steps: string, jobEnv = ""): WorkflowFile {
  return wf(
    ".github/workflows/ci.yml",
    "name: CI\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n" +
      jobEnv + "    steps:\n" + steps + "\n",
  );
}

function kinds(file: WorkflowFile): string[] {
  return scanSecretExfiltration([file]).flatMap((f) =>
    f.items.map((i) => i.kind)
  );
}

const TOKEN_ENV = new Set(["TOKEN"]);

// --- encodedSecretCommand ---------------------------------------------------

Deno.test("encodedSecretCommand - flags each encoding of a secret", () => {
  assertEquals(
    encodedSecretCommand('echo "${{ secrets.T }}" | base64', new Set()),
    "base64",
  );
  assertEquals(
    encodedSecretCommand('echo "$TOKEN" | xxd -p', TOKEN_ENV),
    "xxd",
  );
  assertEquals(encodedSecretCommand("echo ${TOKEN} | rev", TOKEN_ENV), "rev");
  assertEquals(
    encodedSecretCommand("echo $TOKEN | fold -w1", TOKEN_ENV),
    "fold",
  );
  assertEquals(encodedSecretCommand("echo $TOKEN | od -c", TOKEN_ENV), "od");
  assertEquals(
    encodedSecretCommand("echo $TOKEN | cut -c1-4", TOKEN_ENV),
    "cut -c",
  );
  assertEquals(
    encodedSecretCommand('echo "${TOKEN:0:4}"', TOKEN_ENV),
    "slice",
  );
  assertEquals(
    encodedSecretCommand("echo '${{ toJSON(secrets) }}' | base64", new Set()),
    "base64",
  );
  assertEquals(
    encodedSecretCommand("echo $env:TOKEN | base64", TOKEN_ENV),
    "base64",
  );
});

Deno.test("encodedSecretCommand - handles re-wrapped shell", () => {
  assertEquals(
    encodedSecretCommand('\n  echo "${{ secrets.T }}" | base64\n', new Set()),
    "base64",
  );
  assertEquals(
    encodedSecretCommand('echo "${{ secrets.T }}" \\\n  | base64', new Set()),
    "base64",
  );
});

Deno.test("encodedSecretCommand - benign commands stay silent", () => {
  const none = new Set<string>();
  assertEquals(encodedSecretCommand("base64 dist/app.bin", none), null);
  assertEquals(encodedSecretCommand('echo "::add-mask::$X"', TOKEN_ENV), null);
  assertEquals(encodedSecretCommand("deploy --token $TOKEN", TOKEN_ENV), null);
  assertEquals(encodedSecretCommand('echo "${VERSION:0:7}"', TOKEN_ENV), null);
  assertEquals(
    encodedSecretCommand("node build.js $TOKEN", TOKEN_ENV),
    null,
  );
  assertEquals(encodedSecretCommand("code . $TOKEN", TOKEN_ENV), null);
  // The secret and the encoder are in different commands.
  assertEquals(
    encodedSecretCommand("echo $TOKEN; base64 dist/app.bin", TOKEN_ENV),
    null,
  );
  // A non-secret var piped through an encoder.
  assertEquals(encodedSecretCommand("echo $OTHER | base64", TOKEN_ENV), null);
});

Deno.test("encodedSecretCommand - hostile input stays linear", () => {
  const none = new Set<string>();
  // ENCODER_WORD / CUT_CHARS: long run of whitespace then a rejecting char.
  assertEquals(
    encodedSecretCommand("${{ secrets.A }}" + " ".repeat(50_000) + "!", none),
    null,
  );
  assertEquals(
    encodedSecretCommand(
      "${{ secrets.A }} cut " + "-".repeat(50_000) + "x",
      none,
    ),
    null,
  );
  // VAR_SLICE / VAR_REF: long identifier then a rejecting char.
  assertEquals(
    encodedSecretCommand("${" + "A".repeat(50_000) + ":x}", TOKEN_ENV),
    null,
  );
  assertEquals(
    encodedSecretCommand("$" + "A".repeat(50_000) + "!", TOKEN_ENV),
    null,
  );
  // SECRETS_IN_EXPR via secretEnvVars: repeated `${{` openers.
  const env = { env: { A: "${{ ".repeat(20_000) + "x" } };
  assertEquals(secretEnvVars(env, {}, undefined).size, 0);
});

// --- secretEnvVars ----------------------------------------------------------

Deno.test("secretEnvVars - collects workflow, job and step env", () => {
  const vars = secretEnvVars(
    { env: { A: "${{ secrets.A }}", PLAIN: "x" } },
    { env: { B: "${{ secrets.B }}" } },
    { env: { C: "${{ secrets.C }}", D: "${{ github.sha }}" } },
  );
  assertEquals([...vars].sort(), ["A", "B", "C"]);
});

// --- secretWrittenFiles -----------------------------------------------------

Deno.test("secretWrittenFiles - finds targets of secret and env dumps", () => {
  const none = new Set<string>();
  assertEquals(
    secretWrittenFiles('echo "${{ secrets.X }}" > creds.txt', none),
    ["creds.txt"],
  );
  assertEquals(secretWrittenFiles("env > env.txt", none), ["env.txt"]);
  assertEquals(secretWrittenFiles("printenv | tee -a out.log", none), [
    "out.log",
  ]);
  assertEquals(secretWrittenFiles("export -p >> ./dump.txt", none), [
    "dump.txt",
  ]);
  assertEquals(secretWrittenFiles("set > vars.txt", none), ["vars.txt"]);
  assertEquals(
    secretWrittenFiles("Get-ChildItem env: > e.txt", none),
    ["e.txt"],
  );
  assertEquals(secretWrittenFiles("echo $TOKEN > t.txt", TOKEN_ENV), [
    "t.txt",
  ]);
  assertEquals(
    secretWrittenFiles("echo '${{ toJSON(env) }}' > e.json", none),
    ["e.json"],
  );
});

Deno.test("secretWrittenFiles - ordinary writes are ignored", () => {
  const none = new Set<string>();
  assertEquals(secretWrittenFiles("echo hello > out.txt", none), []);
  assertEquals(secretWrittenFiles("set -e", none), []);
  assertEquals(secretWrittenFiles("env FOO=1 make > out.txt", none), []);
  assertEquals(secretWrittenFiles("echo $TOKEN 2>/dev/null", TOKEN_ENV), []);
});

Deno.test("secretWrittenFiles - hostile input stays linear", () => {
  const none = new Set<string>();
  // Unterminated quote then a long run: the quoted-target arm rejects.
  assertEquals(
    secretWrittenFiles("env > " + '"' + "a".repeat(50_000), none).length,
    0,
  );
  assertEquals(secretWrittenFiles("env" + " ".repeat(50_000) + "x", none), []);
  assertEquals(
    secretWrittenFiles("env | tee " + "-a ".repeat(20_000) + '"', none).length,
    0,
  );
});

// --- envDataUploadReason ----------------------------------------------------

Deno.test("envDataUploadReason - GITHUB_ENV and written files", () => {
  const written = new Set(["env.txt", "creds.txt"]);
  for (
    const p of ["$GITHUB_ENV", "${{ env.GITHUB_ENV }}", "${{ github.env }}"]
  ) {
    assertEquals(
      envDataUploadReason(p, new Set()),
      "the upload path includes `GITHUB_ENV`",
      p,
    );
  }
  const wroteInto = (f: string) =>
    `the upload path includes \`${f}\`, a file an earlier step wrote ` +
    "secret or environment data into";
  assertEquals(envDataUploadReason("env.txt", written), wroteInto("env.txt"));
  assertEquals(
    envDataUploadReason('"./creds.txt"', written),
    wroteInto("creds.txt"),
  );
  assertEquals(
    envDataUploadReason("dist/\n./creds.txt\n", written),
    wroteInto("creds.txt"),
  );
});

Deno.test("envDataUploadReason - scoped uploads stay silent", () => {
  assertEquals(envDataUploadReason("dist/", new Set(["env.txt"])), null);
  assertEquals(envDataUploadReason("dist/\ncoverage/", new Set()), null);
});

Deno.test("envDataUploadReason - hostile input stays linear", () => {
  assertEquals(
    envDataUploadReason("${{ " + " ".repeat(50_000) + "x", new Set()),
    null,
  );
  assertEquals(
    envDataUploadReason("$GITHUB_ENV_" + "X".repeat(50_000), new Set()),
    null,
  );
});

// --- scanSecretExfiltration -------------------------------------------------

Deno.test("scanSecretExfiltration - encoded output in a run block", () => {
  const file = workflow(
    '      - run: echo "${{ secrets.T }}" | base64',
  );
  const [finding] = scanSecretExfiltration([file]);
  assert(finding !== undefined);
  assertEquals(finding.findingId, "BP-SECRET-EXFIL-ci");
  assertEquals(finding.severity, "high");
  assertEquals(finding.items.length, 1);
  assertEquals(finding.items[0]!.kind, "encoded-secret-output");
  assertEquals(finding.items[0]!.job, "build");
  assertEquals(finding.items[0]!.stepIndex, 0);
  assertEquals(finding.items[0]!.line, 7);
});

Deno.test("scanSecretExfiltration - job-level env secret with xxd", () => {
  const file = workflow(
    '      - run: echo "$TOKEN" | xxd -p',
    "    env:\n      TOKEN: ${{ secrets.T }}\n",
  );
  assertEquals(kinds(file), ["encoded-secret-output"]);
});

Deno.test("scanSecretExfiltration - re-wrapped shell forms", () => {
  const block = workflow(
    '      - run: |\n          echo "${{ secrets.T }}" |\n            base64\n' +
      '      - run: |\n\n          echo "${{ secrets.T }}" | rev',
  );
  assertEquals(kinds(block), [
    "encoded-secret-output",
    "encoded-secret-output",
  ]);
  const cont = workflow(
    '      - run: |\n          echo "${{ secrets.T }}" \\\n            | base64',
  );
  assertEquals(kinds(cont), ["encoded-secret-output"]);
});

Deno.test("scanSecretExfiltration - fold, od and slicing", () => {
  const env = "    env:\n      TOKEN: ${{ secrets.T }}\n";
  for (
    const cmd of [
      "echo $TOKEN | fold -w1",
      "echo $TOKEN | od -c",
      'echo "${TOKEN:0:4}"',
    ]
  ) {
    assertEquals(
      kinds(workflow(`      - run: ${cmd}`, env)),
      ["encoded-secret-output"],
      cmd,
    );
  }
});

Deno.test("scanSecretExfiltration - toJSON(secrets) serialised", () => {
  const file = workflow(
    "      - run: echo '${{ toJSON(secrets) }}'",
  );
  assertEquals(kinds(file), ["secrets-serialised"]);
  const withBlock = workflow(
    "      - uses: some/action@v1\n        with:\n          data: ${{ toJson(secrets) }}",
  );
  assertEquals(kinds(withBlock), ["secrets-serialised"]);
});

Deno.test("scanSecretExfiltration - GITHUB_ENV artefact upload", () => {
  const file = workflow(
    "      - uses: actions/upload-artifact@v4\n        with:\n" +
      "          path: ${{ env.GITHUB_ENV }}",
  );
  assertEquals(kinds(file), ["env-artifact-upload"]);
});

Deno.test("scanSecretExfiltration - env dump then upload", () => {
  const file = workflow(
    "      - run: env > env.txt\n" +
      "      - uses: actions/upload-artifact@v4\n        with:\n" +
      "          path: env.txt",
  );
  assertEquals(kinds(file), ["env-artifact-upload"]);
});

Deno.test("scanSecretExfiltration - secret file in a multi-line path", () => {
  const file = workflow(
    '      - run: echo "${{ secrets.X }}" > creds.txt\n' +
      "      - uses: actions/upload-artifact@v4\n        with:\n" +
      "          path: |\n            dist/\n            ./creds.txt",
  );
  assertEquals(kinds(file), ["env-artifact-upload"]);
});

Deno.test("scanSecretExfiltration - good workflows stay silent", () => {
  const good = workflow(
    "      - run: base64 dist/app.bin\n" +
      '      - run: echo "::add-mask::$X"\n' +
      "      - run: deploy\n        env:\n          TOKEN: ${{ secrets.T }}\n" +
      '      - run: echo "${VERSION:0:7}"\n' +
      "      - run: node build.js\n" +
      "      - run: code .\n" +
      "      - uses: actions/upload-artifact@v4\n        with:\n" +
      "          path: dist/",
  );
  assertEquals(scanSecretExfiltration([good]), []);
});

Deno.test("scanSecretExfiltration - later-step file is not flagged", () => {
  const file = workflow(
    "      - uses: actions/upload-artifact@v4\n        with:\n" +
      "          path: env.txt\n" +
      "      - run: env > env.txt",
  );
  assertEquals(scanSecretExfiltration([file]), []);
});

Deno.test("scanSecretExfiltration - suppression and dedup", () => {
  const file = workflow('      - run: echo "${{ secrets.T }}" | base64');
  assertEquals(
    scanSecretExfiltration([file], {
      knownOpenFindingIds: ["BP-SECRET-EXFIL-ci"],
    }),
    [],
  );
  assertEquals(
    scanSecretExfiltration([file], {
      suppressedIds: ["BP-SECRET-EXFIL-ci"],
    }),
    [],
  );
  _setSuppressionAllowlist(["nigel"]);
  _setSuppressionCommitAuthors(["nigel"]);
  try {
    const marked = wf(
      ".github/workflows/ci.yml",
      "name: CI\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n" +
        "    steps:\n" +
        "      # best-practice-ignore: BP-SECRET-EXFIL-ci — author=nigel expires=2099-12-31 reviewed\n" +
        '      - run: echo "${{ secrets.T }}" | base64\n',
    );
    assertEquals(scanSecretExfiltration([marked]), []);
  } finally {
    _clearSuppressionAllowlist();
    _clearSuppressionCommitAuthors();
  }
});

Deno.test("scanSecretExfiltration - unparseable YAML fails closed", () => {
  const bad = wf(
    ".github/workflows/bad.yml",
    "jobs: [\n  run: echo ${{ secrets.T }} | base64\n",
  );
  assertEquals(bad.parsed, null);
  const [finding] = scanSecretExfiltration([bad]);
  assertEquals(finding?.items.map((i) => i.kind), ["unparsed"]);
  // An unparseable workflow that never mentions secrets is still reported.
  const noSecrets = wf(".github/workflows/bad2.yml", "jobs: [\n  nothing\n");
  assertEquals(noSecrets.parsed, null);
  const [other] = scanSecretExfiltration([noSecrets]);
  assertEquals(other?.findingId, "BP-SECRET-EXFIL-bad2");
  assertEquals(other?.items.map((i) => i.kind), ["unparsed"]);
});

Deno.test("scanSecretExfiltration - unparsed finding text says not checked", () => {
  const bad = wf(".github/workflows/bad.yml", "jobs: [\n  nothing\n");
  const [finding] = scanSecretExfiltration([bad]);
  assert(finding !== undefined);
  assertEquals(
    finding.title,
    "🔴 Workflow could not be parsed, so the secret-exfiltration check " +
      "could not be run (`.github/workflows/bad.yml`)",
  );
  assertStringIncludes(finding.whyItMatters, "is not valid YAML");
  assertStringIncludes(finding.whyItMatters, "check 27");
  assertStringIncludes(finding.whyItMatters, "could not be run");
  assertStringIncludes(finding.suggestedFix, "Fix the YAML syntax");
  for (
    const text of [finding.title, finding.whyItMatters, finding.suggestedFix]
  ) {
    assert(!/rotate/i.test(text), text);
    assert(!/exposes? secrets/i.test(text), text);
  }
  assertStringIncludes(
    finding.evidence,
    "`.github/workflows/bad.yml`:1 — unparsed: YAML could not be parsed",
  );
});

Deno.test("scanSecretExfiltration - one finding per file, composite skipped", () => {
  const file = workflow(
    '      - run: echo "${{ secrets.T }}" | base64\n' +
      "      - run: echo '${{ toJSON(secrets) }}'",
  );
  const findings = scanSecretExfiltration([
    file,
    { ...file, path: "action.yml", kind: "composite-action" },
  ]);
  assertEquals(findings.length, 1);
  assertEquals(findings[0]!.items.length, 2);
});
