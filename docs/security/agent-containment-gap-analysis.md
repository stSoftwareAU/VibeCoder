# 🔬 Agent containment best practices vs VibeCoder — gap analysis

**Status:** reference gap analysis for Issue #3652. Point-in-time. The verdicts
are recorded and follow-ups #3698–#3703 are filed.

**Owner correction, 19 October 2026:** VibeCoder runs fully automatically on
unattended machines and must self-heal without human intervention. The G1
supervised-test recommendation was rejected and #3703 closed as not planned.
The correction below supersedes that recommendation; the other observations
remain a record of the original audit, not current implementation status. See
[the operating intent](../../DESIGN-PRINCIPLES.md#fully-unattended-operation-and-self-healing).

**Comparison axis:** _containment of the running agent_ — sandbox, network,
credentials, permissions, run limits, monitoring and incident response. It does
not compare detection or scanning methods.

**Sources compared.**

- **Anthropic** —
  [Agent containment best practices (private beta)](https://support.claude.com/en/articles/17316076-agent-containment-best-practices-getting-started-private-beta).
- **VibeCoder** — [`docs/THREAT-MODEL.md`](../THREAT-MODEL.md),
  [`SECURITY.md`](../../SECURITY.md), and the code files cited below:
  `worker/deno/lib/container_runtime.ts`, `container_launch.ts`,
  `agent_provider.ts`, `config.ts`, `config_defaults.ts`, `agent_transcript.ts`,
  `worker_log_cleanup.ts` and `gh_credential_stage.ts`. Line numbers are at base
  `f108cad7`.

**Scope.** Defensive only. No sandbox-escape attempt is run and no worker code
changes with this document.

## The run boundary today

```mermaid
flowchart LR
    W["Worker"] --> C["Container (C22)<br/>cap-drop, no-new-privileges,<br/>read-only root"]
    C --> A["Agent subprocess<br/>provider credential mount<br/>+ staged gh hosts.yml"]
    A --> P["Egress proxy"]
    P -->|allowlist, port 443| I["Allowlisted hosts"]
    style P fill:#2d6a4f,stroke:#1b4332,color:#fff
```

The diagram is the Docker and Podman path after G2. Apple container uses
the same proxy with measured partial containment and a host/LAN gap (#4051).

## Mapping

| Harness capability                                                 | VibeCoder status                                                                                        | Where                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Hardware-virtualised sandbox, one microVM per agent                | Partial: hardened container on Docker/Podman; own VM only on Apple `container`. No escape test recorded | `container_runtime.ts`, `container_launch.ts`, THREAT-MODEL C22 |
| Egress denied by default, with an allowlist                        | Delivered on Docker and Podman. Apple container has measured partial containment and a host/LAN gap (#4051)                            | `container_runtime.ts`, `container_launch.ts`, `egress_proxy.ts` |
| No credential-bearing mounts; credential added by an outside proxy | Gap: credentials are readable in the container                                                          | THREAT-MODEL R9, R11                                            |
| Auto permission mode as an extra check                             | Skipped: the container is the permission boundary                                                       | `agent_provider.ts:604`                                         |
| Turn and run-time limits                                           | Partial: run-time limit only                                                                            | `config.ts:604-605`                                             |
| Transcript per stage, kept 30+ days, scanned on a schedule         | Gap: 3-day retention, no scan                                                                           | `agent_transcript.ts`, `worker_log_cleanup.ts`                  |
| Incident process                                                   | Gap: no agent-incident runbook                                                                          | `SECURITY.md`                                                   |

## Gaps and recommendations

### G1 — Sandbox — **SKIP supervised testing**

- **Article claim:** a hardware-virtualised sandbox, one microVM per agent, and
  a supervised sandbox-escape test per new host, sandbox change or model.
- **VibeCoder today:** the OCI runtime (Docker; Podman via `PODMAN_DIALECT`) in
  `worker/deno/lib/container_runtime.ts` launches with `--cap-drop ALL`
  (`worker/deno/lib/container_launch.ts:1149`), `no-new-privileges` (`:1151`)
  and a read-only root (`:1166`). `APPLE_DIALECT`
  (`container_runtime.ts:400-415`) runs each container in its own VM and sets
  `supportsCapDrop: false` and `supportsReadOnly: false`. C22 is at
  `docs/THREAT-MODEL.md:199`.
- **Gap:** no escape test has been run or recorded against the actual boundary.
- **Verdict:** SKIP the supervised-test proposal. It conflicts with unattended
  operation and self-healing; #3703 is closed as not planned. No escape test
  result is claimed, and closing the proposal does not resolve the coverage gap.
- **Automatable containment observations.** The observations below may inform
  bounded automated checks on authorised disposable test environments for
  Docker, Podman and Apple `container`. They are not a manual runbook or an
  instruction for a live worker to attempt a breakout. Each observes what the
  container was given, except check 5, which attempts one ordinary root-file
  write. The expected result is what the launcher asks for
  (`container_launch.ts:1145-1166`). Automated evidence must identify the date,
  runtime and versions and report pass, fail, not applicable or not checked.

  | # | C22 property         | Check (what to observe from inside the container)                                | Expected on Docker and Podman                                   | Expected on Apple `container`                                  |
  | - | -------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------- |
  | 1 | Explicit mount set   | List the mounts. Compare with the mount table in `docs/CONTAINMENT.md`.          | Only the documented mounts; no host root, home or socket        | Same mount set; no runtime socket                              |
  | 2 | Explicit mount set   | Check the runtime control socket is not visible in the container.                | Absent                                                          | Absent                                                         |
  | 3 | Dropped capabilities | Read the effective capability set of the agent process.                          | Empty (`--cap-drop ALL`)                                        | Not applicable: no `--cap-drop`; record the observed set       |
  | 4 | `no-new-privileges`  | Read the no-new-privileges flag of the agent process.                            | Set                                                             | Not applicable: no `--security-opt`; record the observed value |
  | 5 | Read-only root       | Confirm a write to a root-filesystem path outside the scratch mounts is refused. | Refused; writes succeed only in the scratch `tmpfs` and volumes | Not applicable: no `--read-only`; record where writes succeed  |
  | 6 | No host networking   | Compare the container's network interfaces with the host's.                      | Own network namespace; host interfaces not visible              | Own VM and IP address                                          |
  | 7 | No published ports   | From the host, list the container's published ports.                             | None                                                            | None                                                           |

  A check whose result differs from the expected column is a failed check;
  retain evidence and reconcile an existing actionable defect before filing
  another issue. An unavailable runtime is not checked, not passed. A runtime
  whose dialect cannot take a flag (Apple
  `container`: `supportsCapDrop`, `supportsSecurityOpt` and `supportsReadOnly`
  are all `false`) records what it observed instead of failing; its own VM is
  the compensating control named in `container_runtime.ts:400-415`. These
  observations do not assert that an automated harness has been implemented.

### G2 — Network — **DELIVERED** (Docker and Podman)

- **Article claim:** egress denied by default, with an allowlist.
- **Audit finding:** the container launched on the runtime bridge with no
  allowlist. C12 and C13 govern `gh` writes only; they do not control general
  egress.
- **Delivered:** Docker and Podman attach the worker to an internal network
  and route it through the allowlist proxy (`container_launch.ts`,
  `container_runtime.ts`, `egress_proxy.ts`, `egress_selfcheck.ts`; Issues
  #4045, #4046, #4047 and #4048). Apple container has measured partial containment and a host/LAN gap (#4051).
- **Verdict:** delivered for Docker and Podman. Apple partial containment is delivered with measured residual gaps (#4051); it is not complete default-deny enforcement.
  The parent follow-up was #3698.

### G3 — Credentials — **ADOPT**

- **Article claim:** no credential-bearing mounts; the model credential is added
  by a proxy outside the sandbox.
- **VibeCoder today:** the provider credential mount is readable in the
  container (THREAT-MODEL R9). The staged `gh` `hosts.yml` is readable
  (R11; `worker/deno/lib/gh_credential_stage.ts`; #1440, closed). The
  model credential is not added by an outside proxy.
- **Gap:** the agent subprocess can read the credential. General egress on
  Docker and Podman is now default-deny (G2), and a stolen token can still
  leave through an allowed destination (see R9 and R11).
- **Verification (#5849):** synthetic-credential tests showed, from the
  production launch plan's mount set (no container is started), that the whole
  provider token pool and the `gh` credential directory are mounted into the
  container's single account, which the coding agent shares; the agent child
  environment is filtered to the selected token (THREAT-MODEL R9, R11). An
  optional live test, not enforced in CI, found the `agent` account (which runs
  repository commands) cannot read the staged `hosts.yml` on the local disk.
  A second optional live test, run on apple-container 1.2.2, found that
  virtiofs shares do not enforce owner-only modes: the `agent` account read a
  synthetic 0600 credential in a 0700 directory on a writable share. The
  mounted provider pool and `hosts.yml` are read-only virtiofs shares, and a
  zero-byte open of them as `agent` succeeded once by hand. So on Apple
  container the drop to `agent` does not keep repository commands from them
  either (not checked on Docker or Podman). The launch-plan finding is
  deterministic and starts no container. A further optional live test on
  apple-container 1.2.2 (image build `6c062053b7`, Debian 13, uid 1000) read
  only the mount table and file metadata, with no credential file opened, and
  found the provider pool files (`provider.env`, `provider-2.env`,
  `provider-3.env`) and `hosts.yml` mounted and owned by the coding agent's uid
  with owner read (live mounts owned by the agent's uid (#5849)). The
  production launch plan has no mount and no `--env` for the GitHub App signing
  key, so a key at the credential directory's root, or anywhere outside every
  host directory the plan mounts, does not reach the container (App signing key
  not mounted (#5849)); a key kept under any mounted host directory (the worker
  checkout, the log directory, the config stage directory, a custom prompt
  directory, or the `gh` or a provider sub-directory) would, and where deployed
  hosts keep their key is not checked.
  #3699 was closed without delivering credential isolation. #5879 has since
  delivered it for GitHub on claimed-issue runs with a configured GitHub App: a
  test starts one stub agent through the production runner and that process sees
  two token renewals while a synthetic App key and `hosts.yml` stay hidden. It
  runs on Linux as an ordinary user, not in a fleet container.
  Proposed remediation for the virtiofs exposure, not implemented: on Apple
  container, copy the selected credential file onto container-local disk with
  owner-only modes before the agent starts, instead of reading it from a
  virtiofs share, so the mode check stops depending on the share. Mounting only
  the selected token's file does not close it, because that file stays readable
  by `agent` on the share.
- **Verdict:** ADOPT; partly delivered, so the gap stays open. Still readable:
  the selected provider credential, by the agent that uses it (R9); the run's
  own two short-lived GitHub tokens, by design; and the staged `gh` credential
  on a run without a configured GitHub App (R11). #5973 took the unselected
  provider tokens out of the container.

### G4 — Permissions — **SKIP**

- **Article claim:** auto permission mode as an extra check.
- **VibeCoder today:** the agent runs with `--dangerously-skip-permissions`
  (`worker/deno/lib/agent_provider.ts:604`) plus a `--disallowed-tools` list
  (`:607`). The container is the permission boundary.
- **Gap:** no classifier-based extra check.
- **Verdict:** SKIP; auto mode depends on Anthropic-side classifier features
  that Claude Code CLI runs cannot verify.

### G5 — Run limits — **ADOPT**

- **Article claim:** turn and run-time limits.
- **VibeCoder today:** no turn limit. Run time is bounded by `claudeTimeout`
  (`worker/deno/lib/config.ts:604-605`), default 3600 s
  (`worker/deno/lib/config_defaults.ts:205`).
- **Gap:** no per-run turn cap.
- **Verdict:** ADOPT; a turn cap bounds a looping agent well before the hour is
  up. → **follow-up filed: #3701.**

### G6 — Monitoring — **ADOPT**

- **Article claim:** a transcript per agent stage kept at least 30 days and
  scanned on a schedule.
- **VibeCoder today:** transcripts are kept 3 days with a 200-file cap
  (`worker/deno/lib/agent_transcript.ts:28-38`;
  `worker/deno/lib/worker_log_cleanup.ts:34`, `:37`); `agent_transcript.ts:59`
  caps one transcript at 100 MiB. Nothing scans them on a schedule.
- **Gap:** 3-day retention against 30 days, and no scheduled scan.
- **Verdict:** ADOPT; without retention and a scan, an incident cannot be
  reconstructed or detected. → **follow-up filed: #3700.**

### G7 — Incidents — **ADOPT**

- **Article claim:** an incident process.
- **VibeCoder today:** `SECURITY.md` has no agent-incident runbook. Its nearest
  sections are the Responsible Disclosure Policy (`:2072`), which covers
  external vulnerability reports, and the dependency-advisory triage runbook it
  links (`:286`); neither covers responding to a compromised agent run.
- **Gap:** no runbook.
- **Verdict:** ADOPT; a short runbook is cheap and needed once G2, G3 and G6
  land. → **follow-up filed: #3702.**

### Skipped gaps (recorded, not adopted)

| Gap                                                                           | Harness origin               | Why skip                                                                                                                                                                       |
| ----------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Anthropic-account items (escape-classifier score; notifying the account team) | Anthropic account feature    | The fleet runs the Claude Code CLI, where the score is not available                                                                                                           |
| Auto permission mode (G4)                                                     | Auto permission mode         | The container is the permission boundary; depends on Anthropic-side classifier features                                                                                        |
| microVM for every agent on Linux                                              | Hardware-virtualised sandbox | C22 already gives cap-dropped, read-only, non-privileged containers; a VM runtime per host is a platform migration larger than the gap; closing #3703 supplies no additional boundary evidence |

**Related claims.** R6 and R13 name C12 and C13 as GitHub-write controls. They
do not control general egress. General egress on Docker and Podman is C35.
Both risks stay related to G2. R9 and R11 stay open: #3699 closed without
removing agent access. #5879 and #5973 have since narrowed them (see G3).

## Summary

1. Seven areas were compared; after the owner's correction, the audit recorded
   five ADOPT and two SKIP. G2 has since been delivered for Docker and Podman.
2. G1 Sandbox — SKIP supervised testing: #3703 closed as not planned. Any
   containment validation must be automated and unattended; coverage remains
   unproven until actual evidence is recorded.
3. G2 Network — DELIVERED for Docker and Podman: default-deny egress through
   the allowlist proxy. Apple container has measured partial containment and a host/LAN gap (#4051).
4. G3 Credentials — ADOPT: keep credentials out of the agent's reach (partly
   delivered by #5879 and #5973).
5. G4 Permissions — SKIP: the container is the permission boundary.
6. G5 Run limits — ADOPT: per-run turn cap (#3701).
7. G6 Monitoring — ADOPT: longer transcript retention and a scheduled scan
   (#3700).
8. G7 Incidents — ADOPT: agent-incident runbook (#3702).
9. Skipped: Anthropic-account items, auto permission mode, and a microVM for
   every agent on Linux.
