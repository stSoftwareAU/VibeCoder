# 🛡️ Workflow: Resilience and concurrency

This page is part of the **user manual** for the Vibe Coder. It describes
self-healing, the restart model, issue claiming when multiple workers or humans
are active, and how the appliance coexists with others. For internal details,
see **Further reading** at the end.

---

## ⚡ TL;DR

**Runs unattended and plays nice with others.** Each run: **PID (Process
Identifier) check** (exit if another run is active; kill if stale), **reset
repo** to its remote's default branch (`origin/HEAD`; the running Deno driver is
immune to its own mid-run reset because it loads its modules at process start —
the property the old shadow-copy provided), then the main loop. **Claiming:**
assign self to the issue, wait a moment, re-read assignees — if two workers
claimed, alphabetical login wins and the other backs off. **One PR (Pull
Request) per target branch:** don’t start a new issue for default (or a
milestone) if there’s already an open PR for that branch. **Repeated failure**
on the same item → exit so cron can restart with fresh code. **Defence in
depth:** timeout wrappers on all operations, rate-limit aware retry, persistent
failure/circuit-breaker/cooldown state that survives crashes, heartbeat tracking
during Claude execution, crash cleanup handlers, orphan issue recovery, and
crash notifications via issue comments and webhooks. **Self-assigning phases
release their claim on every terminal exit — including failure** — so a stuck
issue is freed immediately; **out-of-memory is terminal** (fast fail with a
distinct `out_of_memory` diagnostic); **stale-assignment recovery runs every
cycle**, not just at start-up; a **per-handler watchdog** stops a hung call
freezing the loop; and **repeated failure escalates to a human** via
`needs-human`, counted across the whole fleet.

```mermaid
flowchart TD
  Start["run.sh"]
  Pid{PID ok?}
  Copy["Shadow-copy run_core"]
  Reset["Reset repo, cleanup"]
  Loop["Main loop"]
  Fail["Same item fails again?"]
  Exit["❌ Exit for restart"]
  Start --> Pid
  Pid -->|Another running| Out["❌ Exit 0"]
  Pid -->|Stale| Copy
  Pid -->|Go| Copy
  Copy --> Reset
  Reset --> Loop
  Loop --> Fail
  Fail -->|Yes| Exit
  Fail -->|No| Loop
  style Start fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Pid fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Copy fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Reset fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Quota fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Cadence fill:#707070,stroke:,color:#fff
  style Loop fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Fail fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Exit fill:#c45858,stroke:#6b2020,color:#fff
  style Out fill:#707070,stroke:,color:#fff
```

---

## 🎯 Purpose and scope

- **Purpose:** Define how the worker should recover from failures and run safely
  when multiple workers or humans act on the same repos.
- **Scope:** Process lifecycle (run.sh → Deno `run-entrypoint` driver, PID
  guard, run duration); repo reset; disk cleanup; temp cleanup;
  consecutive-failure exit; issue claiming and tie-breaking; open-PR blocking
  for new issues; milestone-aware blocking.

## 🎭 Actors and triggers

- **Triggers:** Cron or launchd invokes `run.sh` periodically. Each run:
  `run.sh` `exec`s the Deno `run-entrypoint` driver, which does the PID check,
  then runs the loop until duration expires or exit (e.g. consecutive failures).
  Multiple machines may run workers concurrently against the same repos.
- **Actors:** run.sh / run.ps1; the Deno `run-entrypoint` driver
  (`run_worker.ts`); Deno commands and libraries; other workers (other
  processes/machines); humans (direct pushes, merges, issue edits).

## 📏 Preconditions / invariants

- **Single process per run:** Only one run_core process per worker repo at a
  time (PID file; stale PIDs terminated after threshold).
- **Shadow-copy:** run_core is copied before execution so in-progress runs are
  not affected by git pull.
- **Claim-before-work:** For any issue-based work, the worker claims the issue
  (assign self, verify, resolve contention) before performing work.
- **Self-heal on repeated failure:** After N consecutive failures on the same
  work item, the process exits so the scheduler (cron/launchd) can start a fresh
  process with updated code.

## ✅ Happy path

### 🔄 Process and restart

1. **run.sh** — Bootstrap PATH, locate Deno, and `exec`
   `deno run … run-entrypoint`. The driver's PID guard: if the PID file exists
   and its process is the worker driver and not stale, exit (another run
   active); if stale (age > threshold), terminate the process tree and remove
   the PID file. No bash script is shadow-copied — Deno loads its modules at
   process start, so the running driver is already immune to a mid-run
   `git reset`.
2. **run-entrypoint driver** (`run_worker.ts`) — Claim PID file; bootstrap
   prelude (PATH, run-id, logging, reset repo to the branch `origin/HEAD` names,
   software-update); validate config; resolve GitHub user; startup housekeeping
   (disk/temp/branch sweeps, except the GitHub branch and merged-PR sweeps,
   which run in the background alongside the loop, Issue #4822); enter the
   `run-core` loop.
3. **Loop** — Each iteration: check work queues in priority order; process at
   most one item; on success reset failure count; on failure track (same item
   key); if consecutive failures ≥ threshold, exit. The end-of-cycle sleep
   starts only while the run target is still ahead and no shutdown was
   requested; it is capped at the time remaining to the target and wakes on
   SIGTERM or SIGINT. Then repeat. Repo scan order is randomised by default
   (`shuffle_repos`) for fairness — see
   [issue-processing.md § Repository scan order](issue-processing.md#-repository-scan-order-fair-scanning-then-oldest-first).
   When a cycle ends with no claimable work in any monitored repo, the worker
   invokes the idle security scanner (gated on a global lock and an idle-cycle
   counter) before sleeping — see
   [Security Scans — Operator Manual](../SECURITY-SCAN.md).
4. **Exit** — Cleanup (descendants, temp files, PID file, terminal title, GitHub
   status); exit. Next cron/launchd run starts a new process.

### 🔁 Container restart backoff and escalation

The container is a disposable execution environment: when it dies, the
supervisor re-invokes the launcher and a fresh container is built and started.
Two failure modes are handled explicitly:

1. **Restart storms.** `loop.sh` / `loop.ps1` no longer sleep a fixed
   `LOOP_SLEEP_SECONDS` regardless of outcome. After each launcher invocation
   they call
   `deno run … mod.ts container-restart-backoff --exit-status <status>`, which
   counts consecutive failures in `${WORK_DIR}/.container_restart_state.json`
   and answers with the seconds to wait — the base sleep doubled per consecutive
   failure, capped at 30 minutes. A clean run resets the counter. If the
   recorder cannot run, the supervisor says so on stderr and falls back to the
   base sleep; it never stops supervising.
2. **A host that cannot heal itself.** `run.sh` / `run.ps1` write the phase they
   reached (`runtime_detection`, `container_egress`, `image_build`,
   `volume_init`, `container_run`) to
   `${VIBE_STATE_DIR:-~/.vibe-coder}/last-launch-phase`, so a failure is
   attributed to **runtime detection**, **image build**, **work volume
   preparation**, **container start** (the runtime's own 125/126/127),
   **container egress** (Issue #997) or the **worker run**. `volume_init` covers
   the `volume create` and ownership-init `run` between the image and the launch
   (Issue #710): those are runtime invocations, and attributing them to runtime
   detection sent operators looking at a phase that had already succeeded. Once
   consecutive failures reach the phase's threshold — **1** for blocked
   container egress, because the host cannot repair its own routing however many
   cycles it spends rediscovering the fault, **2** for a failed image build,
   because the known-good environment cannot be reconstructed at all, **3**
   otherwise — the failure is reported through the existing
   [crash-notification](../../worker/deno/lib/crash_notification.ts) channel
   (GitHub issue comment on the issue that was in flight, plus the optional
   webhook).
3. **A host whose containers cannot reach the network** (Issue #997). Before the
   build, each launcher runs `container-egress-probe`: one short container that
   opens a TCP connection to a **literal address** (`1.1.1.1:443` by default,
   `VIBE_EGRESS_PROBE_TARGET` to change it). A name would not do — the container
   bridge is the host itself, so DNS answers while every packet past the gateway
   is dropped. The same address is then tried **from the host**, and that
   comparison is what separates three conditions a 135-second `curl` inside a
   build could not:

   | container  | host       | verdict          | what the launcher does                                                                                                                                                                             |
   | ---------- | ---------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | reaches it | –          | `reachable`      | builds and launches as before                                                                                                                                                                      |
   | blocked    | reaches it | `egress_blocked` | writes the `container_egress` phase marker, **parks** (exit 88) without building, and escalates once with the hop table, the host's reject routes and any tunnel interface holding a default route |
   | blocked    | blocked    | `network_down`   | waits: the evidence carries the network-unavailable marker, so the streak does not climb the ladder and nobody is paged (Issue #949)                                                               |
   | not run    | –          | `inconclusive`   | launches exactly as before — a probe that cannot run never blocks a host                                                                                                                           |

   A parked host backs off at the **ceiling** (30 minutes) rather than climbing
   from the base sleep, and each parked cycle emits a `host_parked` self-heal
   event naming it as unavailable capacity with the reason
   `container_egress_blocked` — the worker cannot repair a reject route on the
   container bridge, so the honest behaviour is to stop burning cycles and say
   why.

   That event carries the capacity as a number, in the slot-utilisation
   vocabulary of Issue #925
   (`slot-utilisation: host=… slots=2 … unavailable=3600s unavailable_reason=container_egress_blocked`),
   and the
   [green-gate report](../CONTAINMENT.md#green-gate-evidence-is-the-fleet-actually-running-contained)
   for that host leads with
   `Availability | unavailable — container_egress_blocked`. Four hosts share
   this configuration, so a parked one is read as capacity the fleet has lost
   rather than as a machine that went quiet.

4. **An escalation channel that floods, or loses the escalation.** The threshold
   used to be re-evaluated every cycle, so failures 3, 4, 5 … 54 of one ongoing
   condition each filed their own report — 59 `escalated` events for a handful
   of incidents, one streak reporting 54 times — and an escalation the channel
   rate-limited was dropped with no retry and no record. The channel itself is
   the host's own **`callbacks.host_failure` hook** (Issue #2108,
   [Callbacks](../CALLBACKS.md#host-level-failures--callbackshost_failure)): the
   public escalation issues the recorder once filed when the crash channel had
   nobody to tell are gone — they published a host's outage to a public
   repository. It writes nothing to GitHub now. A streak is identified by its
   **phase and its start**, and:
   - it escalates **once, on the threshold crossing**, then re-notifies on a
     **decaying schedule** — crossing, then hourly, then daily — so a genuinely
     stuck host stays visible without filling the channel;
   - a re-notification is marked as one: the payload's `delivery` is `first` on
     the crossing and `repeat` afterwards, with the count, so a hook updates the
     incident it already has rather than opening another. The crash channel
     still runs beside it, unchanged — a comment on whatever issue was in flight
     plus `CRASH_WEBHOOK_URL`, carrying its own body marker
     (`VIBE_CONTAINER_ESCALATION:<phase>:<streak start>`) — and its result is
     recorded as `crashChannel`, but with a hook configured it no longer decides
     whether anybody was told;
   - a **delivery that did not land is queued and retried** on the next cycle
     rather than dropped — a channel refusing us is exactly the state in which a
     worker most needs to raise its hand. Retries are capped (5 attempts) and
     then fall back to the re-notify schedule. A host with **no hook
     configured** has nothing to retry: it records the `escalated` event locally
     with `hookStatus: no_hook_configured` and keeps the schedule, and a
     malformed `callbacks` block records `config_invalid` rather than being read
     as "nothing configured";
   - an escalation still undelivered at the cap, or whose streak ends before it
     ever landed — the host recovered, a pause was scheduled, or the fault moved
     to a different phase — is emitted as an `escalation_lost` self-heal event
     with result **failed**, and the attempts that were lost are named in the
     next report that does get through.
5. **A host that is merely out of quota.** Quota exhaustion is neither of the
   above: the worker stops on purpose, with the reset already known, so backing
   off exponentially, escalating and rebuilding the container are all wrong
   answers. The run declares the pause twice — it exits **75**
   (`QUOTA_PAUSE_EXIT_STATUS`, a status no crash produces), and it writes
   `~/logs/quota-pause.json`, which crosses the container boundary on the one
   host mount both sides share. The recorder **consumes** that marker, so it can
   only ever explain the invocation that just ended: a later run that genuinely
   crashes while the quota is still out has no marker of its own and backs off
   exactly as before. A quota pause **resets the failure streak**, escalates
   nothing, claims no recovery, and re-probes at a **fixed cadence**
   (`--quota-pause-sleep-seconds`, default 3600 s) — clamped down when the
   window reopens sooner, never grown — because the quota may be _extended_
   before its stated reset and a host whose interval doubles every cycle would
   not notice.

6. **A host that was merely stopped.** `run.sh` forwards SIGTERM/SIGINT to the
   runtime client and exits with **that client's** status, which on the fleet's
   macOS hosts is **255** when the container is stopped under it. So an
   operator's `kill`, a launchd stop or a host shutdown was indistinguishable
   from a crash: it climbed the failure ladder, and three of them escalated a
   host that was working — with a report advising the reader to look at the
   container runtime, which for a stop is a phantom (Issues #879, #1072). The
   signal trap now declares what it knows in
   `${VIBE_STATE_DIR:-~/.vibe-coder}/last-launch-termination`, and the recorder
   **consumes** it, as it does the quota-pause marker. A stop **carries the
   streak through untouched** — counted neither up (it is not this host failing)
   nor down (an operator restarting a broken host must not erase the evidence) —
   escalates nothing, claims no recovery, and waits the base cadence, because
   whoever stopped the run wants it back. Three defences stop a leftover
   silencing a genuine failure: the launcher clears the marker at the start of
   every launch, the recorder consumes it, and a marker older than an hour is
   refused loudly. The **supervisor's own** deadline kill (`timeout`'s 124/137)
   is exempt and stays a failure: a cycle that had to be killed is a fault the
   host must escalate for (Issue #322).

7. **A container whose root filesystem went read-only.** On GRQ-23 (2026-10-03)
   guest write errors made ext4 remount the container root `emergency_ro`. The
   worker went on cycling and logged
   `Claude health check failed — skipping cycle` every two minutes until a human
   stopped the container, roughly 2 h 20 min short of the launch cap. Nothing
   inside that container can repair it; a fresh container can, because
   volume-init fscks every named volume at launch. So at the top of every cycle,
   before anything that needs to write, the worker probes its filesystems: it
   creates and deletes a file in `/tmp`, `/var/tmp`, `TMPDIR` and both state
   volumes (`…-agent-state`, `…-approval-state`), and it reads `/proc/mounts`
   for `emergency_ro`. A plain `ro` root is the deliberate `--read-only` of
   Issue #516 and is not a fault, and neither is a write refused for any reason
   other than an I/O-class error (`Read-only file system`, `Input/output error`,
   `Structure needs cleaning`, …). A fault logs one `ERROR: [ROOT_FS_READ_ONLY]`
   line, fires the cycle callback with `host_fault`, and ends the run with exit
   **74** (`ROOT_FS_FAULT_EXIT_STATUS`, `EX_IOERR`) before the provider health
   check runs, so it is never recorded as a provider or issue failure. The
   recorder classifies 74 as `root_fs_fault`: it waits only the **base
   cadence**, never the grown backoff, and emits a `root_fs_fault` self-heal
   event. It still **counts on the failure streak** and escalates at the
   `worker_run` threshold, because a host whose disk keeps faulting needs its
   operator (Issue #3179).

Every action — backoff, recovery, escalation, quota pause, stop, root-filesystem
fault — is emitted as a structured self-heal event, so it appears in
`self-heal-summary` rather than only in a host log.

```mermaid
flowchart TD
  Loop["loop.sh / loop.ps1"]
  Launch["run.sh — writes phase marker"]
  Status{"Exit status, quota-pause<br/>and termination markers"}
  Reset["Reset counter<br/>self-heal: recovered"]
  Quota["Reset counter, no escalation<br/>self-heal: quota_pause"]
  Stopped["Carry the streak through<br/>self-heal: terminated"]
  Count["Increment consecutive failures<br/>self-heal: restart_backoff"]
  RootFs["Increment consecutive failures,<br/>backoff stays at the base cadence<br/>self-heal: root_fs_fault"]
  Threshold{"Failures ≥ phase threshold?<br/>egress 1, image build 2, otherwise 3"}
  Due{"New streak, retry due,<br/>or re-notify due?<br/>(crossing → hourly → daily)"}
  Dedup["Suppressed — this streak<br/>is already reported"]
  Escalate["Crash channel, then the<br/>callbacks.host_failure hook<br/>(delivery: first / repeat)"]
  Delivered{"Hook exited 0?<br/>(no hook: nothing left to try)"}
  Queue["Queue for retry next cycle<br/>self-heal: escalated (skipped)"]
  Lost["self-heal: escalation_lost<br/>(failed — nobody was told)"]
  Cadence["Sleep the fixed quota cadence<br/>(~1 hour, never grown)"]
  Sleep["Sleep the recommended backoff"]
  Loop --> Launch --> Status
  Status -->|0| Reset --> Sleep
  Status -->|75, or a marker| Quota --> Cadence
  Status -->|"signalled (not 124/137)"| Stopped --> Sleep
  Status -->|74 root filesystem fault| RootFs --> Threshold
  Status -->|any other non-zero| Count --> Threshold
  Threshold -->|No| Sleep
  Threshold -->|Yes| Due
  Due -->|No| Dedup --> Sleep
  Due -->|Yes| Escalate --> Delivered
  Delivered -->|Yes| Sleep
  Delivered -->|No| Queue --> Sleep
  Queue -->|attempts exhausted| Lost --> Sleep
  Sleep --> Loop
  Cadence --> Loop
  style Loop fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Launch fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Status fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Threshold fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Due fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Delivered fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Reset fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Quota fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Cadence fill:#707070,stroke:,color:#fff
  style Count fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Dedup fill:#707070,stroke:,color:#fff
  style Escalate fill:#c45858,stroke:#6b2020,color:#fff
  style Queue fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Lost fill:#c9184a,stroke:#800f2f,color:#fff
  style Sleep fill:#707070,stroke:,color:#fff
```

Under the canonical cron/launchd/systemd/Task Scheduler model there is no
supervising process between runs, so `run.sh` / `run.ps1` record their own
outcome on the way out and the same counting and escalation apply — the
scheduler's fixed interval is the retry. `loop.sh` / `loop.ps1` set
`VIBE_SUPERVISOR_RECORDS_OUTCOME`, which tells the launcher to leave the
recording to them: one failure is counted once, never twice.

**Every outcome record must be able to name its host and its cause.** The hook
payload's `host` is how an operator's channel tells one machine's outage from
another's — so a recorder that cannot read `Deno.hostname()` reports every host
in the fleet as the same `unknown-host`, traceable to no machine. Deno refuses
that read without `--allow-sys=hostname`, so **all four** call sites (`run.sh`,
`run.ps1`, `loop.sh`, `loop.ps1`) pass it; `findOutcomeRecordInvocations`
([`outcome_record_gate.ts`](../../worker/deno/lib/outcome_record_gate.ts)) is
the gate that keeps them in step. Alongside it, `--launch-log <path>` gives the
report the failing run's own output: `loop.sh` and `loop.ps1` pass that cycle's
launch log (Issue #1402), and `run.sh` / `run.ps1` pass the failed build's log
or the container capture (below) — an escalation that cannot say _why_ the step
failed is a report nobody can act on, which is what Issues #709, #710, #711,
#720 and #1029 were. A launch that succeeded is never quoted, and the launcher
deletes its build log only **after** the outcome has been recorded.

**A launch that failed quotes what the container said (Issues #711, #720,
#1029).** Both launchers stream the `run` client's stderr to the console _and_
keep a copy, and any launch that started a container and did not exit 0 hands
that copy over as `--launch-log`. For a start the runtime refused — exit
**125**, **126** or **127**, the statuses that become a `container_start`
escalation — the copy carries the client's own refusal. For every other non-zero
status it carries the worker's own error lines, which is what a `worker_run`
escalation is about: exit **1** _is_ the worker reporting its bootstrap, config,
credential or loop failure. Withholding the copy for those statuses is what left
Issues #994, #995, #996 and #1029 naming a phase and a status and nothing else,
and it also disabled the network-unavailable suppression below, because the
recorder reads that marker out of the log it is handed. A launch that exited 0
is never quoted: there is no failure for its output to be the evidence of.

Each launcher copies the stream the way its host can. `run.sh` tees through a
FIFO rather than a pipeline, because the watchdog reaps by PID and a pipeline
would put `tee`'s PID there instead of the client's. `run.ps1` pumps the
redirected stream in bounded slices from the thread that waits on the client:
`Register-ObjectEvent` handlers do not run while the runspace is blocked in
`WaitForExit`, so an event-based tee would hold the container's output back
until the run ended, and `ReadToEnd` would deadlock a long run outright —
pumping _is_ the wait, so the output stays live and the watchdog deadline stays
enforced. A host where neither launcher can open its capture launches anyway and
says so on stderr: a missing capture costs the report its cause, never the run.

### 🪓 Wedged container watchdog

Backoff only helps once the launcher returns. On host-23 it never did: a worker
container's VM stopped answering mid-run, the worker's own run-duration timer
never fired, and the host-side `container run` client waited on the dead VM for
ever — so `run.sh` never returned and `loop.sh` sat blocked for three hours,
leaking a 1 GB VM. `container stop`, `container kill`,
`container kill --signal KILL` and an apiserver restart all refused the record
("running and can not be deleted"); only a SIGKILL of the host-side
`container run` and `container-runtime-linux` processes cleared it. Two layers
make that automatic:

1. **Outer watchdog (primary).** The launch plan carries a `watchdog` deadline —
   the worker's own maximum run duration plus a 10-minute margin,
   `VIBE_CONTAINER_WATCHDOG_SECONDS` to override — and both launchers wait on
   the runtime client under it instead of for ever. On expiry (or on the early
   check below)
   `deno run … mod.ts container-reap --name <container> --client-pid <pid>` runs
   `<runtime> kill` first and, if the container is still there after a 30-second
   grace (`VIBE_CONTAINER_REAP_GRACE_SECONDS`), SIGKILLs the runtime client and
   every host process whose argv carries the container name. `run.sh` also
   checks early (Issue #5161): every `VIBE_GUEST_SILENCE_CHECK_SECONDS`
   (default 300) it looks for a worker log silent for
   `VIBE_GUEST_SILENCE_SECONDS` (default 900, `0` turns it off) and, only then,
   probes the guest with `container exec <name> true` twice (30 seconds each).
   If neither answers, it rereads the newest log and the current time; resumed
   logging or unavailable fresh evidence prevents early reaping. Probe time
   counts towards the original watchdog deadline, and the early check is bounded
   by the remaining budget (without a host timeout command, early checks are
   skipped). If the fresh evidence still shows silence it reaps the container at
   once, with the same evidence and exit status. The marker the early command
   writes records that decision, not a finished reap: if the command then exits
   non-zero (cut short by the remaining-deadline bound, or the container
   survived), the watchdog runs the ordinary reaper itself, with its own
   300-second budget, before the launcher exits **87**. A guest that answers is
   never reaped early; `run.ps1` keeps the deadline alone. On `run.sh`, a
   deadline that passes while the client still runs first reads the guest's
   uptime through exec: if it is at least `VIBE_WATCHDOG_SUSPEND_MIN_SECONDS`
   (default 120, `0` turns it off) below the elapsed time, the host suspended
   the VM, so the deadline is extended by the suspended time, for at most one
   further deadline in all (Issue #5544). The launcher then exits **87** — a
   named reason, outside the runtime CLI's own 125/126/127 range — so the
   supervisor backs off and the next cycle runs: "wedged for ever" becomes "one
   lost cycle".
2. **Pre-launch reaper (belt and braces).** Before each launch the same command
   runs with `--stale`, reaping every `vibe-coder-*` container older than the
   deadline, or with no live launcher process behind it — which is also how a
   wedge that outlived a host reboot is caught. It runs before the image build,
   so a leaked VM is not still holding the host's memory through it.

The control-plane probe that `loop.sh` runs beside each run (Issue #323) exits
once its `loop.sh` is gone or changes parent, or once the container it watched
has gone away (Issue #4568). If the control plane stays unresponsive after the
runtime kill, `loop.sh` records the matching host-side `container run` client's
start time and checks both its container-command match and unchanged start time
immediately before SIGTERM and again before SIGKILL after the five-second grace
period. It skips either signal when the client has exited, changed identity, no
longer matches, or its identity cannot be read; when Deno and the worker module
are available, the watchdog reaper still runs to SIGKILL runtime processes whose
executable and argv identify that container. If no matching helper is found, the
reaper logs that fact. It does not sweep Virtualization VM processes: a VM's
PPID of 1 does not identify its owner. A live `loop.sh` re-parented mid-cycle,
for example after a `nohup` session logs out or its terminal closes, loses its
probe until the next cycle records the new parent. A fresh `loop.sh` reaps
registered probes an earlier supervisor orphaned from the same checkout at
start-up. Probes orphaned before registration was introduced have no record and
still require a manual kill; identify them carefully before signalling them.

```mermaid
flowchart TD
  Probe["Control-plane probe fails repeatedly"] --> RuntimeKill["Try runtime kill"]
  RuntimeKill --> StillRunning{"Container still running?"}
  StillRunning -->|No| Done["Recovery complete"]
  StillRunning -->|Yes| Client["Check client argv and start time"]
  Client -->|Identity holds| Term["SIGTERM client; wait 5 seconds"]
  Term --> CheckAgain{"Same argv and start time?"}
  CheckAgain -->|Yes| Kill["SIGKILL client"]
  CheckAgain -->|No| Reaper["Reap matching runtime helper"]
  Client -->|Exited, changed or unverified| Reaper
  Kill --> Reaper
  Reaper --> Done
```

Every forced reap is emitted as a `container_wedged` self-heal event, so
`self-heal-summary` surfaces a chronically wedging host instead of losing it in
a local log. Diagnosing the VM wedge itself is out of scope — the fleet survives
it either way.

**Hard-kill evidence (Issue #4253).** Before the reap kills anything, the
watchdog's `container-reap --evidence-dir <worker log dir>` writes
`hard-kill-<container>-<epoch>.json` into the host-visible worker log directory
— the one the next container mounts, so the record outlives the container it
describes. It records the host, the container, the run id (`unknown` when it is
not in the worker log tail or the transcript name), the last worker-log line and
its timestamp, and the last tool call from the newest `agent-*.jsonl`
transcript. It also keeps the evidence: the last ~200 lines of the newest
`worker*.log`, the tail of the newest agent transcript, the runtime's boot logs
(`container logs --boot`; other runtimes `logs --tail 200`) and — only when a
probe `exec` answers within 10 seconds — the guest's `ps`, `/proc/meminfo` and
`/proc/pressure/{cpu,memory,io}`. It also records the host's own state, read on
the host at capture and so present even when the guest does not answer its probe
(Issue #5250): `evidence.hostState.disk` (free and total bytes of the filesystem
holding the evidence directory, from `df -kP`) and `evidence.hostState.memory`
(the host memory pressure level, plus available and total bytes on Linux; macOS
gives the level only). Records written before this change have no `hostState`
and still parse. Every step is bounded (10 seconds per `exec`, 15 seconds per
other step). Collection stops at 60 seconds in all, and any field not yet read
is recorded as not collected; the file is then written, which can take up to a
further 15 seconds. A step that fails is recorded as `unavailable: <cause>`, all
text is redacted before it is cut, using the same redaction the worker applies
to GitHub bodies, and capture never fails the reap, though it delays the kill by
up to about 75 seconds. Only `run.sh` passes `--evidence-dir` today: the
PowerShell launcher's deadline reap does not, so a wedge reaped by `run.ps1`
writes no record yet.

On the next worker start the record is reported and then archived in
`~/logs/hard-kill-archive/`. The worker files one `bug` issue in
`stSoftwareAU/VibeCoder`, or adds a follow-up comment to the open issue for the
same signature, carrying only the run's facts and figures derived from the
record, never the evidence text, because that repository is public. A new
issue's body carries the silence before capture, the guest-probe state, guest
memory, guest pressure, the last liveness tick, host disk and host memory. The
tick comes from the newest `[liveness] run-pressure` or `[liveness] tick=` line
in the worker log tail. If neither appears, the field reads
`not in the log tail`. A follow-up comment carries one line per recurrence:
capture time, host, container, run, last step logged, silence, guest-probe
state, host disk and host memory, with no guest memory or guest pressure. Each
host figure reads `not available` when unreadable or absent from an older
record. It then fires the `failure` callback once with `outcome.failureClass`
`hard_kill`. If filing fails, the file is kept for the next launch and the error
is logged. See
[a hard-killed run](../CALLBACKS.md#a-hard-killed-run--failureclass-hard_kill)
(Issue #4254).

```mermaid
flowchart TD
  Start["run.sh / run.ps1"]
  Pre["🪓 container-reap --stale<br/>(leaked vibe-coder-* containers)"]
  Launch["🚀 runtime run &lt;container&gt;"]
  Deadline{"exited within the<br/>watchdog deadline?"}
  Normal["Exit with the container's status"]
  Evidence["hard-kill record (run.sh only)<br/>captured first, delays the kill by at most ~75 s"]
  Kill["&lt;runtime&gt; kill &lt;container&gt;"]
  Grace{"gone after the<br/>grace period?"}
  Sigkill["SIGKILL the runtime client<br/>+ the runtime helper"]
  Event["self-heal event: container_wedged"]
  Wedged["Exit 87 — next cycle runs"]
  Start --> Pre --> Launch --> Deadline
  Deadline -->|yes| Normal
  Deadline -->|no| Evidence --> Kill --> Grace
  Grace -->|yes| Event
  Grace -->|no| Sigkill --> Event
  Event --> Wedged
  style Start fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Launch fill:#2d6a4f,stroke:#1b4332,color:#fff
  style Deadline fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Grace fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Sigkill fill:#c45858,stroke:#6b2020,color:#fff
  style Wedged fill:#c9184a,stroke:#800f2f,color:#fff
  style Normal fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
```

### 🤝 Claiming under concurrency

1. **Assign** — Worker assigns itself to the issue via GitHub API.
2. **Wait** — Brief sleep (e.g. 2s) for GitHub eventual consistency.
3. **Verify** — Re-read issue assignees.
4. **Single assignee (self):** Claim success; proceed.
5. **Multiple assignees:** Contested; alphabetical tie-break on assignee logins;
   winner keeps claim; losers unassign themselves and skip.

### 🕵️ An idle pool slot states why — and keeps looking

A slot that found no work used to `return` without writing a single line. In the
hour after `s1` claimed GRQ#4202 (Issue #219), `s2` logged **nothing** while a
dozen eligible `top-priority` issues waited: a two-slot pool ran as one and the
log could not say so. Three behaviours close that hole:

- **Every slot exit names its reason.** `no eligible work`, `deadline`,
  `shutdown`, `drain`, `exit`, `find-error` — each is written at INFO with the
  `[sN]` prefix, so an idle slot is distinguishable from a working one by
  reading the log alone.
- **An empty scan is quantified.** The line carries
  `considered=N eligible=N skipped=N top-skips=reason=count,…`, taken from the
  scan's own diagnostic counts. Those counts now ride the scan result, so they
  are visible **without** `ISSUE_FINDER_DEBUG` (which is off in production).
- **A slot that finds nothing re-scans.** While a sibling slot still holds work,
  the empty slot sleeps `sleep_interval` and scans again, so work that becomes
  claimable mid-cycle is picked up within one interval. Only when _no_ sibling
  is running does the slot retire — that is the pool draining so the cycle's
  maintenance ladder can run, and it says so (`stop reason=no-work`).

**The sentence agrees with its counters (Issue #1573).** Only a scan with
`eligible=0` reads `no eligible work:`. A scan that found work no slot could
claim reads `N eligible, none claimable: claim-refusals=<reason>=<n>,… |`
instead — _eligible_ means "passed the per-issue filter", while the stop means
"nothing claimable now". What refused an eligible issue is the **claim path**
(`already_assigned`, `recent_claim`, `stream_busy`, `stream_affinity`, …), so
that is the tally the sentence leads with (Issue #2404); `top-skips` follows and
is the _finder's_ tally — why the other issues were never eligible. The line
used to say "top-skips names what refused them", which was false, and for 23
hours it attributed a fleet-wide `stream_affinity` deadlock to `needs-human` and
`pr-blocked`. Eligible issues with no recorded refusal read
`claim-refusals=(none recorded)` rather than nothing. Asserting both at once
reads as a self-contradiction and costs a human an investigation before they can
establish it was benign. Every such line closes with the note that `considered`
and `eligible` count issues while `skipped` counts skip decisions, repo-level
ones included, so the three need not sum.

A slot that loses the `tryAcquire` race also drops the winning repository's
cached issue list before scanning again, so the next scan cannot be served the
same ranking that just lost from the 600 s cache.

```mermaid
flowchart TD
  Scan["Slot scans for work"] --> Found{"Issue found?"}
  Found -->|Yes| Race{"Won tryAcquire?"}
  Race -->|Yes| Work["Claim and process"]
  Race -->|"No — sibling won"| Drop["Drop that repo's cached<br/>issue list, scan again"]
  Drop --> Scan
  Found -->|No| Log["Log: 'no eligible work' when eligible=0,<br/>else 'N eligible, none claimable'<br/>+ claim-refusals by reason<br/>+ considered / eligible / skipped<br/>+ top skip reasons"]
  Log --> Sibling{"Any sibling slot<br/>still working?"}
  Sibling -->|Yes| Wait["Sleep sleep_interval,<br/>re-scan"]
  Wait --> Scan
  Sibling -->|No| Retire["stop reason=no-work —<br/>pool drains, cycle continues"]
  style Scan fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Found fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Race fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Sibling fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Work fill:#5ab078,stroke:#1d5a35,color:#1a1a1a
  style Drop fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style Log fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Wait fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Retire fill:#707070,stroke:#3a3a3a,color:#fff
```

**Implementation:** `runSlot` in
[run_core.ts](../../worker/deno/lib/run_core.ts), `formatScanSummary` in
[issue_finder_logger.ts](../../worker/deno/lib/issue_finder_logger.ts).

### 🔍 Milestone-aware repo availability (multi-worker contention)

When multiple workers share the same GitHub username, the worker prefers repos
with no assigned issues to avoid contention. However, this preference is
**milestone-aware**: a repo is only considered "fully busy" when **every work
stream** (each milestone plus non-milestone) has assigned work. If only the
non-milestone stream is occupied (e.g. a stuck PR targeting the default branch),
milestone issues in the same repo remain eligible. This prevents a single stuck
default-branch PR from blocking all milestone work. See
[milestones.md](milestones.md#-milestone-aware-repo-availability) for details.

### 🔀 One PR per target branch (open-PR blocking)

- In each repo, issues target either the **default branch** (no milestone) or a
  **milestone branch**. The owner's rule is **one fleet PR per slot; multiple
  milestones mean multiple PRs** (Issue #2663): up to `fleet_pr_slots` fleet PRs
  (default `8`, per repository in `repo_config`) to the default branch, and one
  PR per milestone branch.
- When selecting an issue for **implementation**, the worker skips a milestone
  issue if the fleet already has an open PR to that milestone's branch, and a
  non-milestone issue once the fleet's open PRs on the default branch reach the
  cap. Only fleet accounts count (`github_user` plus `fleet_pr_authors` ∪
  `service_accounts`); a human's PR never does. This is enforced at **issue
  selection** time. (The same user may be shared by many Vibe Coders, one per
  hostname; PRs are identified by author.) Issues with `ignore-open-prs` (added
  by an allowed author) bypass this check for any target branch (default or
  milestone). See [projects-and-dependencies.md](projects-and-dependencies.md)
  and [milestones.md](milestones.md).
- **Non-implementation workflows are exempt:** Planning, question, and
  refinement finders do not check for open PRs. These workflows only interact
  with the issue itself (comments, labels, sub-issues) and never create branches
  or PRs, so the constraint is irrelevant. See
  [planning-and-questions.md](planning-and-questions.md#-open-pr-blocking-does-not-apply).

## 📊 Diagram: self-healing and restart

```mermaid
flowchart TD
  Cron["Cron / launchd"]
  Run["run.sh"]
  PidCheck{PID file, running?}
  Stale{Stale?}
  Kill["Terminate process tree"]
  Exec["exec deno run-entrypoint"]
  Exit0["Exit 0"]
  Reset["Bootstrap: reset repo to origin/HEAD branch"]
  Loop["Main loop"]
  Fail["Track failure"]
  ExitFail["Exit for restart"]
  Cron --> Run
  Run --> Exec
  Exec --> PidCheck
  PidCheck -->|Yes, not stale| Exit0
  PidCheck -->|Stale| Stale
  PidCheck -->|No / invalid| Reset
  Stale --> Kill
  Kill --> Reset
  Reset --> Loop
  Loop --> Fail
  Fail --> ExitFail
  style Cron fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style Run fill:#d4bc7a,stroke:#6b5510,color:#1a1a1a
  style PidCheck fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Stale fill:#b892c8,stroke:#4a2d5a,color:#1a1a1a
  style Kill fill:#c45858,stroke:#6b2020,color:#fff
  style Exec fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Exit0 fill:#707070,stroke:,color:#fff
  style Reset fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Quota fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Cadence fill:#707070,stroke:,color:#fff
  style Loop fill:#6ba3c4,stroke:#1d4a6a,color:#1a1a1a
  style Fail fill:#e0a050,stroke:#8b4500,color:#1a1a1a
  style ExitFail fill:#c45858,stroke:#6b2020,color:#fff
```

## 📊 Diagram: concurrent claim

When two workers claim the same issue, both assign themselves; after a short
pause they re-read assignees. If both are present, **alphabetical login wins**
and the other unassigns and skips. No user action needed.

```mermaid
%%{init: {'theme':'base', 'themeVariables': { 'primaryTextColor':'#1a1a1a', 'noteBkgColor':'#f0f0f0', 'noteTextColor':'#1a1a1a', 'noteBorderColor':'', 'actorBkg':'#e8e8e8', 'actorTextColor':'#1a1a1a', 'signalTextColor':'#1a1a1a'} }}%%
sequenceDiagram
  participant W1 as Worker A
  participant GH as GitHub
  participant W2 as Worker B
  Note over W1,W2: Both see the same eligible issue
  W1->>GH: Assign self to issue
  W2->>GH: Assign self to issue
  Note over W1,W2: Brief pause (GitHub consistency)
  W1->>GH: Re-read assignees
  W2->>GH: Re-read assignees
  GH-->>W1: [A, B]
  GH-->>W2: [A, B]
  Note over W1,W2: Tie-break: alphabetical by login
  rect rgb(90, 176, 120)
  Note right of W1: ✅ A wins → proceed with work
  W1->>W1: Continue implementation
  end
  rect rgb(196, 88, 88)
  Note right of W2: ❌ B loses → back off
  W2->>GH: Unassign self (B)
  end
```

_If the diagram is hard to read in dark mode, try light mode or view the file on
GitHub._

## 🔀 Decision points and exceptions

- **Git reset fails (e.g. network):** run_core exits with failure; do not run on
  stale code.
- **Disk above threshold:** Delete and recreate WORK_DIR; then continue.
- **Consecutive failure threshold reached:** Exit so external scheduler
  restarts; do not loop forever on same failing item.
- **Claim lost:** Log and skip; do not retry same issue this run.
- **Issue cooldown:** After an issue fails, it is skipped for
  `issue_retry_cooldown` seconds (default 600 = 10 minutes). This prevents the
  worker from immediately re-picking a failing issue, allowing it to process
  other issues in the meantime. The cooldown is per-issue, file-based (bash 3.2
  compatible), and persisted to disk so it survives restarts.
- **Already-complete detection:** When Claude produces zero output (no code
  changes), the worker runs a short follow-up prompt asking Claude if the issue
  is already complete in the codebase. If confirmed, the issue is auto-closed.
  This handles cases where work was done via a different PR or branch but the
  original issue was never linked/closed.
- **Remote branch recovery:** When no local changes exist but the remote feature
  branch has commits from a prior attempt (e.g., worker crashed after push), the
  worker fast-forwards and creates the PR instead of failing.
- **Timeout wrappers:** All GitHub CLI and git operations are wrapped with
  configurable timeouts (60s default, 120s for merge/rebase). A hung network
  call can't block the worker indefinitely — it times out, logs the failure
  distinctly, and moves on.
- **Rate-limit aware retry:** When the worker hits an HTTP 429, it reads the
  `Retry-After` header and sleeps for exactly the right duration. A distinct
  exit code (223) signals rate-limit exhaustion so callers can back off
  intelligently rather than burning retries.
- **Pre-Claude validation:** Before invoking Claude (and spending credits), the
  worker validates that the repository is in a clean state — no uncommitted
  changes, no detached HEAD, no divergence from remote. Catches problems early
  and cheaply.
- **Heartbeat during Claude execution:** Background heartbeat updates run while
  Claude is working, so stuck-issue detection can react within minutes rather
  than waiting for the full timeout (default 2 hours).
- **Idempotent PR creation:** Before creating a PR, the worker checks for
  existing PRs on the same branch. If a duplicate is found (e.g., from a retry
  after a partial failure), the existing PR is reused rather than creating a
  confusing second PR.
- **Crash window fix:** The heartbeat is now recorded immediately after claiming
  an issue (not after setup), and a trap handler runs on unexpected exit to
  unassign the worker and remove heartbeat files. This closes the window where a
  crash between claim and first heartbeat would leave an issue permanently
  orphaned.
- **Orphan recovery:** The stuck issue detector now also checks for issues
  assigned to the worker with no heartbeat file at all — a scenario that arises
  when the worker crashes between claiming and recording its first heartbeat.
  After a 30-minute grace period, these orphans are unassigned and made
  available for retry.
- **Persistent failure state:** Failure counts, circuit breaker state, and
  cooldown timers are saved to disk (`.failure_state`, `.circuit_breaker_state`,
  `.cooldown_state`). State survives crashes and expires automatically (1 hour
  default). This prevents crash-restart loops where the worker forgets its
  failure history and blindly retries the same failing work.
- **Crash notifications:** When the worker exits unexpectedly, it posts a
  comment on the GitHub issue it was working on and optionally fires a webhook
  (`CRASH_WEBHOOK_URL`) for integration with Slack, PagerDuty, etc. Rate-limited
  (600s default) to prevent notification spam during rapid crash-restart loops.
  Enhanced (751) with: **worker log tail** (last 100 lines with key errors
  highlighted), **Claude output tail** (last 100 lines in a collapsible
  section), **work stage** (which phase was in progress — e.g.,
  `running_claude`, `running_quality_checks`), **elapsed time** (how long the
  work had been running), and **system context** (uptime, disk free, memory
  pressure).
- **Pre-flight quality baseline:** Before making changes, the worker runs
  `./quality.sh` on the clean repo to establish a baseline. Failure comments
  then distinguish pre-existing issues from worker-introduced regressions,
  reducing false blame on the worker.
- **PR blocking alerts:** When open PRs block all eligible issues in a
  repository for longer than `REPO_BLOCKED_ALERT_HOURS` (default 24), the worker
  posts a warning comment on the blocking PR(s). The alert suggests merging,
  closing, or adding the `ignore-open-prs` label. Milestone-merge PRs are
  excluded from blocking.
- **Periodic health checks with caching:** Health checks (Claude CLI and GitHub
  authentication) are cached for a configurable TTL (Time To Live, default 300
  seconds = 5 minutes) to avoid repeated expensive checks during scan cycles.
  Cache files (`.health_cache_claude`, `.health_cache_gh_auth`) are stored in
  `WORK_DIR` and automatically invalidated after failures. Configurable via
  `HEALTH_CHECK_CACHE_TTL`.
- **Claude authentication detection:** If the Claude CLI (Command Line
  Interface) session has expired, the worker detects it immediately and exits
  with a clear, actionable error message ("run `claude login`") instead of
  failing cryptically.
- **Combined claim + heartbeat comment:** The first claim comment and the first
  heartbeat comment are merged into a single comment on the issue, replacing the
  previous pattern where the worker posted two separate comments seconds apart.
  This reduces notification noise and trims one GitHub API call per issue.
- **Push gated on git state, not Claude stdout:** When deciding whether to push
  and reply on a PR-feedback iteration, the worker now consults the local git
  state (`git status`, `git log origin/<branch>..HEAD`) instead of trying to
  parse Claude's stdout. This eliminates a class of "forgotten push" bugs where
  Claude reported success but the worker never pushed because the textual marker
  did not match.
- **Self-healing duplicate-PR race:** When an external PR closes the issue while
  the worker is preparing its own PR, the worker now detects the
  merged-and-closed state during the recovery path, abandons its branch cleanly,
  and posts a comment instead of failing the run.
- **Pre-flight merged-PR check:** Phase 0 of issue processing checks whether a
  PR that already closes the issue has been merged. If so, the issue is closed
  and the worker moves on without ever invoking Claude.
- **Release the claim on terminal failure:** The self-assigning phase processors
  (grill-me, clarity, planning, refinement, question, revision) hand the ball
  back to the developer when they finish — and they let go of the issue on
  **every** terminal exit: success, label hand-off, _and_ terminal failure. So
  even when a phase fails, the worker unassigns itself (best-effort, after
  posting its failure marker) rather than leaving the issue stuck on a worker
  with no live heartbeat. A freed issue can be picked up immediately by the next
  worker, and the assigned-without-heartbeat recovery (below) stays quiet
  instead of posting a spurious "Automatic recovery" comment ~30 minutes later.
  All processors route their terminal paths through one shared `releaseClaim`
  helper, extended to the full set in. See the **Release the claim on terminal
  failure** entry in [DESIGN-PRINCIPLES.md](../../DESIGN-PRINCIPLES.md) and
  [Worker Internals](../INTERNALS.md) for the implementation.
- **Out of memory is terminal:** If Claude exhausts memory (a V8 heap-exhaustion
  / OOM), the worker treats it as a **terminal** failure — it errors out fast
  rather than pausing or retrying, because waiting cannot reclaim memory. The
  failure is surfaced with its own distinct `out_of_memory` diagnostic (never
  mislabelled as a timeout or rate-limit pause), so an operator can tell at a
  glance that the run ran out of memory and should reduce issue scope or get
  more host memory. A run that already pushed a PR before the OOM is still
  credited as self-healed. See
  [Worker Internals → Out-of-memory is terminal](../INTERNALS.md) for detail.
- **Per-cycle stale-assignment recovery:** The GitHub-side recovery scans —
  which detect issues assigned to the worker with no live heartbeat and free
  them for retry — run on **every** scan cycle, not just at start-up. So a
  leaked assignment is recovered within a cycle rather than waiting for a worker
  restart, and a just-freed issue is available to the same cycle's new-work
  scan. The scan reuses the per-iteration issue cache, so a quiet cycle costs no
  extra GitHub API calls and adds no log noise when it recovers nothing. See the
  **Per-cycle stale-assignment recovery** entry in
  [DESIGN-PRINCIPLES.md](../../DESIGN-PRINCIPLES.md).
- **Per-handler dispatch watchdog:** Each maintenance handler in the main loop
  (PR feedback, CI fixes, revisions, etc.) is bounded by a watchdog so a hung
  `gh` or network call can't freeze the whole loop and stall the fleet. A hard
  timeout (default 600 seconds) abandons a wedged handler, logs a `[watchdog]`
  line naming the priority and handler, and advances to the next item; a soft
  warning (default 120 seconds) keeps slow-but-not-stuck handlers visible in the
  logs. A handler that keeps working after its agent returns gets a **floor**
  instead of that flat 600 seconds — the agent's own timeout plus an allowance
  for the tail — so planning is never abandoned mid-repair just because it
  started late in a cycle (planning: 1800 s agent + 600 s gate/repair tail =
  2400 s). While the handler's own agent is still producing output, an expired
  hard timeout is re-armed on the issue path's progress-extension settings, up
  to an absolute ceiling of one agent budget (3600 s) from dispatch; a stalled
  handler is abandoned at the base timeout as before. An abandonment terminates
  only the agent runs that handler started — never an issue slot's — and its
  ERROR line names the PR or comment the handler was on. A handler that fails
  for an ordinary reason (e.g. a rate limit) propagates as before — the watchdog
  only catches genuine hangs. See the **Per-handler dispatch watchdog** entry in
  [DESIGN-PRINCIPLES.md](../../DESIGN-PRINCIPLES.md).
- **Consecutive-failure escalation to humans:** When the same work item keeps
  failing, the worker eventually stops re-claiming it and escalates by applying
  the `needs-human` label (with an explanatory comment) so a person can take a
  look. The failure count is tallied across **all** worker identities, so the
  escalation still fires when several workers in a fleet take turns failing the
  same item — no single worker has to hit the threshold alone. This is the
  loop's terminating backstop: combined with releasing the claim on failure
  (above), a stuck item is freed for retry and, if it keeps failing, handed to a
  human rather than retried forever.

## 📚 Further reading

- **Internals:** [Worker Internals](../INTERNALS.md) — run loop, issue
  selection, PR monitoring, milestone/dependency handling.
- **Implementation details:** [run.sh](../../run.sh),
  [worker/deno/lib/run_worker.ts](../../worker/deno/lib/run_worker.ts),
  [worker/deno/lib/pid_guard.ts](../../worker/deno/lib/pid_guard.ts),
  [worker/deno/lib/claim_issue.ts](../../worker/deno/lib/claim_issue.ts),
  [worker/deno/lib/failure_tracker.ts](../../worker/deno/lib/failure_tracker.ts),
  [worker/deno/lib/circuit_breaker.ts](../../worker/deno/lib/circuit_breaker.ts),
  [worker/deno/lib/cooldown_state.ts](../../worker/deno/lib/cooldown_state.ts),
  [worker/deno/lib/disk_space.ts](../../worker/deno/lib/disk_space.ts),
  [worker/deno/lib/issue_finder.ts](../../worker/deno/lib/issue_finder.ts),
  [worker/deno/lib/stuck_issue_detector.ts](../../worker/deno/lib/stuck_issue_detector.ts),
  [worker/deno/lib/crash_cleanup.ts](../../worker/deno/lib/crash_cleanup.ts),
  [worker/deno/lib/crash_notification.ts](../../worker/deno/lib/crash_notification.ts),
  [worker/deno/lib/health_check_cache.ts](../../worker/deno/lib/health_check_cache.ts),
  [worker/deno/lib/git_timeout.ts](../../worker/deno/lib/git_timeout.ts),
  [worker/deno/lib/gh_wrapper.ts](../../worker/deno/lib/gh_wrapper.ts),
  [worker/deno/lib/claude_auth.ts](../../worker/deno/lib/claude_auth.ts),
  [worker/deno/lib/repo_blocked_alert.ts](../../worker/deno/lib/repo_blocked_alert.ts),
  [worker/deno/lib/quality_helpers.ts](../../worker/deno/lib/quality_helpers.ts),
  [worker/deno/commands/diagnose_repo.ts](../../worker/deno/commands/diagnose_repo.ts),
  [worker/deno/lib/claim_release.ts](../../worker/deno/lib/claim_release.ts),
  [worker/deno/lib/handler_watchdog.ts](../../worker/deno/lib/handler_watchdog.ts),
  [worker/deno/lib/claude_executor.ts](../../worker/deno/lib/claude_executor.ts).
- **User docs:** [README.md](../../README.md),
  [DEPLOYMENT.md](../DEPLOYMENT.md), [issue-processing.md](issue-processing.md),
  [milestones.md](milestones.md).
