## Summary

Replace the host installer's Deno dependency with a Python standard-library
bootstrap. Both launcher wrappers retain version-driven builds, staged
replacement and checkout-update recovery. Credential-like checkout paths no
longer hide later build-failure causes, and Unicode installation paths survive
legacy Windows output encodings.

Part of #6238

## Spec

### Intent and Rationale

- Complete the Deno-free bootstrap prerequisite before the host command ports.
  The issue requires a separate build/install stage, followed by one command per
  pair of PRs, with `container-launch-plan` last.
- Follow the parent issue #6235's owner policy, “Rust for serious work, Python
  for scripts”, without requiring Rust or Deno to install the Rust executable.

### Essential Design Decisions

- `ensure_host_vibecoder` owns installation. An exact executable version match
  returns before Rust/Cargo probes; other versions build with the Rust pin in
  `container/tools.json`, `--release --locked` and private staging. Candidate
  validation precedes same-filesystem replacement.
- Both wrappers select Python 3.11+ in isolated mode and retain rustup's PATH
  fallback. The helper emits UTF-8; PowerShell temporarily selects UTF-8 for
  decoding native output and restores its prior encoding.
- Bootstrap diagnostics mask credential-labelled line suffixes, URL credentials
  and long or wrapped runs. Later unrelated diagnostic lines are retained.
  Benign text may also be masked.
- Installation failures remain warnings while host commands still use Deno,
  retaining checkout-update recovery. The first command port must require
  installation before invoking Rust. Setup provisioning remains separate.

### Undiscoverable Facts

- PR #6321 delivered the existing CI version gate and host installation; PR
  #6348 subsequently preserved launch after installer failure while no host
  command uses Rust. This diff replaces the bootstrap, not those CI workflows.
- Parent issue #6235 was re-read in this pass and explicitly prescribes Python
  for scripts. Independent Spec review received only the diff and #6238 body;
  Standards review received only the diff and `CODING-STANDARDS.md`. Neither
  reviewer executed tests.
- The independent reviewers cannot verify the parent policy override from their
  restricted inputs. The author retains the Python bootstrap and its local
  diagnostic filter to satisfy the owner-directed Deno retirement.

## Evidence

CLI/bootstrap change; no visual surface changed.

- Eight new regressions failed against the previous implementation, then passed
  after the fixes: two installer disk-full cases, two Unicode-path cases and
  four real launcher cases across Bash/PowerShell and supervised/unsupervised
  runs. Launcher stderr must retain the failure cause from both the initial
  install and post-update recheck.
- `worker/deno/tests/host_vibecoder_install_test.ts` asserts retained executable
  bytes and version, staging cleanup, returned paths and concrete failure
  causes. Unicode cases force Python's output encoding to cp1252; the PowerShell
  case also forces its native-output decoder to cp1252 before invoking the
  wrapper. These are Linux simulations, not native Windows runs.
- Read the host installer section in `docs/DEPLOYMENT.md` and the Rust port
  sequence in `docs/EXTENDING.md`. The diff updates both manuals and README's
  prerequisite list; deployment guidance now describes retained later
  diagnostics and UTF-8 output.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — A source change without a higher version cannot merge, shown by
  a test. — evidence: `worker/deno/tests/rust_version_gate_test.ts` (three tests
  passed in this pass) — reviewer: missing — reason: the gate is inherited from
  PR #6321; the reviewer could not independently verify its implementation or
  refusal test because neither appears in the permitted diff. This is an
  evidence limit, not a finding that the existing gate is defective.
- **partial** — A host with the current version installed starts without running
  Cargo. A host with any other version, or none, builds first. — evidence:
  `infra/host/ensure_vibecoder.py` and
  `worker/deno/tests/host_vibecoder_install_test.ts` — reviewer: partial —
  reason: exact matches skip Rust/Cargo and other versions attempt a build, but
  both launchers continue after installation failure; Bash's configuration-only
  upgrade also precedes installation.
- **met** — A failed build leaves the installed program and its recorded version
  as they were, and says what failed. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts` cases “preserves a
  disk-full cause after a credential-like checkout path” and real launcher
  disk-full cases; both install attempts retain the cause — reviewer: met
- **missing** — The existing tests for each command pass against the Rust. —
  reviewer: missing — reason: the fourteen host command ports and their test
  migrations remain, in the issue's prescribed PR pairs.
- **missing** — `container-launch-plan` gives the same plan for every fixture,
  and the capability security evaluation still passes. — reviewer: missing —
  reason: the final command port, fixture parity and capability evaluation
  remain.
- **partial** — `run.sh` starts no Deno command. — evidence:
  `infra/host/ensure_vibecoder.py` and installer rejecting-Deno-sentinel tests —
  reviewer: partial — reason: the installer starts no Deno, but host commands
  still do.
- **unrequested** — Python 3.11+ becomes a host prerequisite even for a matching
  installed version. — reviewer: unrequested — reason: #6238 alone does not
  specify it; the author retains it under parent #6235's Python script policy as
  the Deno-free bootstrap prerequisite.
- **unrequested** — Conservative Python diagnostic masking includes benign long
  or wrapped text. — reviewer: unrequested — reason: ancillary protection for
  bootstrap diagnostics while the shared Deno redactor cannot be invoked without
  restoring the dependency being removed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Tests asserted internal restart-backoff invocations and
  arguments rather than observable outcomes. — evidence:
  `worker/deno/tests/host_vibecoder_install_test.ts` — reason: fixed in this
  diff; those assertions were removed and the independent reviewer confirmed
  their removal. Observable launch, diagnostic and executable-preservation
  checks remain.
- **violation** — PR summary accounting-coverage claims contradicted the revised
  tests. — evidence: this summary's Evidence and Test Plan — reason: fixed in
  this diff; removed accounting/deduplication claims and recorded current tests.
- **clean** — The reviewer checked removal of the superseded installer,
  standard-library reuse, staged validated replacement, interpreter overrides,
  prerequisite recovery controls, shared cross-language metadata fixtures and
  documentation of migration limits. New regressions assert observable
  diagnostics, paths, versions, retained bytes and staging cleanup.

Reviewer applicability question: the Deno-only and shared-redactor standards
conflict literally with the diff's cited Python bootstrap policy. The author
verified the superseding owner policy in #6235; the reviewer's restricted inputs
could not establish that override. This is recorded separately from clean areas.

## Test Plan

- `cd worker/deno && deno task test:unit tests/host_vibecoder_install_test.ts < /dev/null`:
  87 passed, zero failed, including the eight observed failing-then-passing
  regressions. Both Bash and Linux PowerShell ran.
- `cd worker/deno && deno task test:unit tests/rust_version_gate_test.ts < /dev/null`:
  three passed, zero failed, including shared malformed-metadata fixtures.
- Deno formatting and lint, Python syntax, PowerShell parsing and diff
  whitespace checks passed for the changed implementation/tests.
- The full quality gate has not been rerun after these fixes in this pass; the
  worker reruns it before completion. Native Windows/macOS, configuration
  integration and Checkov were not run in this pass.

## Merge verification

Required GitHub CI and the worker's final quality/verifier checks remain
pending. The independent reviews above judge the supplied cumulative diff, not
CI results.

## Remaining work and limits

The command ports, Rust-backed command tests, launch-plan parity/capability
checks and Deno-free launchers remain. Installation failures currently warn to
preserve checkout-update recovery. No follow-up issue was created; #6238 remains
open as a partial delivery.
